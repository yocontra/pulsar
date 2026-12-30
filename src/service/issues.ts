import type { IssueDetails, IssueSource } from "../http/wire.ts";
import {
	issueFromBranch,
	issueFromPr,
	issueFromText,
	readIssue,
} from "../issues.ts";
import { githubSlug } from "../prs.ts";
import { fail, RpcError } from "../rpc.ts";
import type { ResolvedTranscript } from "../transcripts/tailer.ts";
import { newParseState, type TranscriptEvent } from "../transcripts/types.ts";
import type { Agent } from "../types.ts";
import { headAsync } from "../util.ts";
import type { Principal } from "./caller.ts";
import {
	externalKeyFromBranch,
	externalKeyFromText,
	readForgeIssue,
} from "./forges.ts";
import type { PoolView } from "./pool.ts";
import type { Registry } from "./registry.ts";

const HEAD_BYTES = 256 * 1024;
const NULL_FIRST_TTL_MS = 5 * 60_000;
const yieldLoop = () => new Promise<void>((resolve) => setImmediate(resolve));

interface IssueOpsOptions {
	registry: Registry;
	pool: () => PoolView | null;
	resolve: (
		agent: Agent,
	) => ResolvedTranscript | null | Promise<ResolvedTranscript | null>;
	prLookup: boolean;
	firstMessage: boolean;
}

export function firstOperatorText(events: TranscriptEvent[]): string | null {
	for (const e of events)
		if (e.role === "user" && e.kind === "text" && !e.subtype && e.text.trim())
			return e.text;
	return null;
}

export class IssueOps {
	private o: IssueOpsOptions;
	private first = new Map<string, { text: string | null; at: number }>();

	constructor(o: IssueOpsOptions) {
		this.o = o;
	}

	private own(agent: Agent): number | null {
		for (const t of agent.tags) {
			if (!t.startsWith("issue:") || t === `issue:${agent.meta.autoIssue}`)
				continue;
			const n = Number(t.slice(6));
			if (Number.isSafeInteger(n) && n > 0) return n;
		}
		return null;
	}

	current(agent: Agent): { n: number; source: IssueSource } | null {
		const own = this.own(agent);
		if (own) return { n: own, source: "tag" };
		const auto = Number(agent.meta.autoIssue || 0);
		if (auto > 0)
			return {
				n: auto,
				source: (agent.meta.issueFrom as IssueSource) || "branch",
			};
		return null;
	}

	async firstMessage(agent: Agent): Promise<string | null> {
		const key = `${agent.id}\0${agent.sessionId ?? ""}`;
		const hit = this.first.get(key);
		if (
			hit !== undefined &&
			(hit.text !== null || Date.now() - hit.at < NULL_FIRST_TTL_MS)
		)
			return hit.text;
		if (!this.o.firstMessage) return null;
		const cacheNull = () => {
			this.first.set(key, { text: null, at: Date.now() });
			return null;
		};
		const r = await this.o.resolve(agent);
		if (r?.source.kind !== "file") return cacheNull();
		let head = await headAsync(r.source.path, HEAD_BYTES);
		const nl = head.lastIndexOf("\n");
		head = nl >= 0 ? head.slice(0, nl + 1) : "";
		if (!head) return cacheNull();
		let events: TranscriptEvent[] = [];
		try {
			events = r.parse(head, newParseState({ atStart: true, cwd: agent.cwd }));
		} catch {
			return cacheNull();
		}
		const text = firstOperatorText(events);
		this.first.set(key, { text, at: Date.now() });
		return text;
	}

	async refresh() {
		const reg = this.o.registry;
		const live = new Set<string>();
		for (const agent of reg.live()) {
			if (agent.id.includes("/")) continue;
			live.add(agent.id);
			if (this.own(agent)) {
				reg.setAutoIssue(agent, null, null);
				continue;
			}
			let n = issueFromBranch(agent.branch);
			let from: IssueSource = "branch";
			const pr = Number(agent.meta.autoPr || 0) || null;
			if (!n && pr && agent.cwd && this.o.prLookup) {
				n = await issueFromPr(agent.cwd, pr);
				from = "pr";
			}
			if (!n) {
				n = issueFromText(
					await this.firstMessage(agent),
					githubSlug(agent.repoUrl ?? null),
					pr,
				);
				from = "message";
			}
			reg.setAutoIssue(agent, n, n ? from : null);
			await yieldLoop();
		}
		for (const key of this.first.keys())
			if (!live.has(key.split("\0")[0]!)) this.first.delete(key);
	}

	async details(id: string, as?: Principal): Promise<IssueDetails> {
		const agent = this.o.registry.get(id);
		if (!agent) {
			const pool = this.o.pool();
			if (!id.includes("/") || !pool) fail("not_found", `no agent ${id}`);
			const none: IssueDetails = {
				agent: id,
				number: null,
				issue: null,
				reason: "unsupported",
				message: "That machine runs an older Pulsar.",
			};
			if (!pool.issueRead) return none;
			try {
				const r = (await pool.issueRead(id, as)) as IssueDetails;
				return { ...r, agent: id };
			} catch (e) {
				if (e instanceof RpcError && e.code === "unsupported") return none;
				throw e;
			}
		}
		const keyTag = agent.tags.find((t) =>
			/^issue:[A-Z][A-Z0-9]{1,7}-\d{1,6}$/.test(t),
		);
		const cur = this.current(agent);
		const extKey =
			keyTag?.slice(6) ??
			(cur?.source === "tag" ? null : externalKeyFromBranch(agent.branch));
		if (!cur && !extKey) {
			const msgKey = agent.cwd
				? externalKeyFromText(await this.firstMessage(agent))
				: null;
			if (!msgKey)
				return { agent: id, number: null, issue: null, reason: "no_issue" };
			const ext = await readForgeIssue(agent.cwd, { key: msgKey });
			return {
				agent: id,
				source: "message",
				...(ext ?? { number: null, issue: null, reason: "no_github" }),
			};
		}
		let guess: IssueDetails | null = null;
		if (extKey) {
			const ext = await readForgeIssue(agent.cwd, { key: extKey });
			if (ext) {
				const found: IssueDetails = {
					agent: id,
					source: keyTag ? "tag" : "branch",
					...ext,
				};
				const absent =
					!ext.issue &&
					(ext.reason === "not_found" || ext.reason === "no_github");
				if (keyTag || !cur || !absent) return found;
				guess = found;
			}
		}
		if (!cur)
			return { agent: id, number: null, issue: null, reason: "no_issue" };
		const base = { agent: id, number: cur.n, source: cur.source };
		const orGuess = (r: IssueDetails): IssueDetails =>
			guess &&
			!r.issue &&
			(r.reason === "not_found" || r.reason === "no_github")
				? guess
				: r;
		if (!agent.cwd)
			return orGuess({ ...base, issue: null, reason: "no_github" });
		const gh = await readIssue(agent.cwd, cur.n);
		if (gh.issue || gh.reason !== "no_github")
			return orGuess({ ...base, ...gh });
		const forge = await readForgeIssue(agent.cwd, { number: cur.n });
		if (forge) return orGuess({ ...base, ...forge });
		return orGuess({ ...base, ...gh });
	}
}
