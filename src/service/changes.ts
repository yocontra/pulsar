import { readChanges, readFileDiff } from "../changes/read.ts";
import type { Lane } from "../exec.ts";
import type { ChangesMode, ChangesSummary, FileDiff } from "../http/wire.ts";
import { fail } from "../rpc.ts";
import type { Store } from "../store.ts";
import type { ResolvedTranscript } from "../transcripts/tailer.ts";
import type { Agent } from "../types.ts";
import type { Principal } from "./caller.ts";
import { hasHistoricalEdits } from "./changes-history.ts";
import type { ChildHistoryWindows, ChildPage } from "./child-changes.ts";
import type { RemoteChanges } from "./pool.ts";
import { isLocalSubagentId, splitAddress } from "./pool.ts";

const HISTORY_RETRY_MS = 60_000;

export interface ChangesOptions {
	machineId?: string;
	child?: {
		resolve(id: string): Promise<Agent | undefined>;
		page: ChildPage;
		stamp(id: string): Promise<string | null>;
	};
	store: Pick<Store, "metaGet" | "metaSet">;
	pollMs?: number;
	debounceMs?: number;
	activity?: (agentId: string, fn: () => void) => () => void;
	transcript?: (
		agent: Agent,
	) => ResolvedTranscript | null | Promise<ResolvedTranscript | null>;
}

export class Changes {
	remote: RemoteChanges | null = null;
	private readonly store: ChangesOptions["store"];
	private readonly lookup: (agentId: string) => Agent | undefined;
	private readonly pollMs: number;
	private readonly debounceMs: number;
	private readonly activity: ChangesOptions["activity"];
	private readonly transcript: ChangesOptions["transcript"];
	private readonly machineId: string | undefined;
	private windows?: ChildHistoryWindows;
	private readonly child: ChangesOptions["child"];
	/** Only summary metadata is cached. A file request checks the current transcript. */
	private readonly childSummaries = new Map<
		string,
		{ revision: string; summary: ChangesSummary; until: number }
	>();
	private readonly history = new WeakMap<
		Agent,
		{ identity: string; until: number; result: Promise<boolean | null> }
	>();

	constructor(
		lookup: (agentId: string) => Agent | undefined,
		opts: ChangesOptions,
	) {
		this.lookup = lookup;
		this.store = opts.store;
		this.child = opts.child;
		this.machineId = opts.machineId;
		this.pollMs = opts.pollMs ?? 4000;
		this.debounceMs = opts.debounceMs ?? 400;
		this.activity = opts.activity;
		this.transcript = opts.transcript;
	}

	private historical(
		agent: Agent,
		cwd: string,
		root: string,
		identity: string,
	): Promise<boolean | null> {
		const cached = this.history.get(agent);
		const now = Date.now();
		if (cached?.identity === identity && cached.until > now)
			return cached.result;
		const result = (async () =>
			hasHistoricalEdits(
				(await this.transcript?.(agent)) ?? null,
				cwd,
				root,
			))().catch(() => false);
		this.history.set(agent, {
			identity,
			until: now + HISTORY_RETRY_MS,
			result,
		});
		return result;
	}

	private homeChild(id: string) {
		const address = splitAddress(id);
		return address &&
			address.machineId === this.machineId &&
			isLocalSubagentId(address.localId)
			? address.localId
			: null;
	}

	private remoteId(agentId: string): boolean {
		return (
			Boolean(this.remote) &&
			!isLocalSubagentId(agentId) &&
			agentId.includes("/") &&
			!this.lookup(agentId)
		);
	}

	private async childRead(
		id: string,
		mode: ChangesMode,
		lane: Lane,
		path?: string,
		cursor?: string,
	) {
		const agent = await this.child?.resolve(id);
		if (!agent || !this.child) fail("not_found", `no child ${id}`);
		const { childChanges, ChildHistoryWindows, pollRevision } = await import(
			"./child-changes.ts"
		);
		const stamp = mode === "worktree" ? await this.child.stamp(id) : null;
		const pollHead = stamp === "poll" ? await this.child.page(id, null) : null;
		const revision = JSON.stringify([
			id,
			pollHead ? pollRevision(pollHead) : stamp,
			agent.cwd,
			agent.sessionId,
			agent.createdAt,
		]);
		const now = Date.now();
		const cached = this.childSummaries.get(id);
		if (
			path === undefined &&
			!cursor &&
			stamp &&
			cached?.revision === revision &&
			cached.until > now &&
			(!cached.summary.nextCursor ||
				this.windows?.has(cached.summary.nextCursor))
		)
			return { summary: cached.summary, diff: null };
		this.windows ??= new ChildHistoryWindows();
		const output = await childChanges(
			agent,
			mode,
			lane,
			(child, page) =>
				!page && pollHead
					? Promise.resolve(pollHead)
					: this.child!.page(child, page),
			this.windows,
			revision,
			cursor,
			path,
		);
		if (output.summary.available) {
			const key = `changes.seen.child:${JSON.stringify([id, agent.sessionId, agent.createdAt, agent.cwd])}`;
			if (output.summary.hasChanges) {
				if (cursor && cached?.revision === revision)
					cached.summary.hasChanges = true;
				if (this.store.metaGet(key) === null) this.store.metaSet(key, "1");
			} else if (
				output.summary.changesHistoryIncomplete &&
				this.store.metaGet(key) !== null
			)
				output.summary.hasChanges = true;
		}
		if (path === undefined && !cursor && stamp && output.summary.available) {
			this.childSummaries.delete(id);
			if (this.childSummaries.size >= 64)
				this.childSummaries.delete(this.childSummaries.keys().next().value!);
			this.childSummaries.set(id, {
				revision,
				summary: output.summary,
				until: now + 10_000,
			});
		}
		return output;
	}

	private agent(agentId: string): Agent {
		const agent = this.lookup(agentId);
		if (!agent) fail("not_found", `no agent ${agentId}`);
		return agent;
	}

	async summary(
		agentId: string,
		mode: ChangesMode,
		as?: Principal,
		lane: Lane = "user",
		cursor?: string,
	): Promise<ChangesSummary> {
		const child = this.homeChild(agentId);
		if (child)
			return {
				...(await this.summary(child, mode, as, lane, cursor)),
				agent: agentId,
			};
		if (this.remoteId(agentId))
			return this.remote!.summary(agentId, mode, as, cursor);
		if (isLocalSubagentId(agentId))
			return (await this.childRead(agentId, mode, lane, undefined, cursor))
				.summary;
		if (cursor) fail("bad_cursor", "Only child changes have older windows");
		const agent = this.agent(agentId);
		if (!agent.cwd)
			return {
				agent: agentId,
				mode,
				available: false,
				reason: "no_cwd",
				repo: null,
				root: null,
				branch: null,
				head: null,
				upstream: null,
				base: null,
				files: [],
				total: 0,
				truncated: false,
				added: 0,
				removed: 0,
				stamp: "no_cwd",
			};
		const cwd = agent.cwd;
		const key = `changes.seen:${agent.id}:${agent.sessionId ?? agent.meta.gen ?? agent.createdAt}`;
		const resumeKey = agent.meta.resumeKey;
		const { summary } = await readChanges(cwd, mode, lane);
		let hasChanges = this.store.metaGet(key) !== null;
		let historyIncomplete = false;
		if (!hasChanges && summary.available) {
			hasChanges = summary.total > 0;
			// A clean worktree may already have committed its changes.
			if (!hasChanges && mode === "worktree" && (summary.base?.ahead ?? 0) > 0)
				hasChanges = (await readChanges(cwd, "base", lane)).summary.total > 0;
			if (!hasChanges && this.transcript && summary.root) {
				const identity = JSON.stringify([key, resumeKey, cwd, summary.root]);
				const history = await this.historical(
					agent,
					cwd,
					summary.root,
					identity,
				);
				if (agent.cwd === cwd && agent.meta.resumeKey === resumeKey) {
					hasChanges = history === true;
					historyIncomplete = history === null;
				}
			}
			if (hasChanges) this.store.metaSet(key, "1");
		}
		return {
			agent: agentId,
			...summary,
			hasChanges,
			...(historyIncomplete ? { changesHistoryIncomplete: true } : {}),
		};
	}

	/** One file's diff; not_found unless the current summary lists the path. */
	async file(
		agentId: string,
		mode: ChangesMode,
		path: string,
		as?: Principal,
		cursor?: string,
	): Promise<FileDiff> {
		const child = this.homeChild(agentId);
		if (child) return this.file(child, mode, path, as, cursor);
		if (this.remoteId(agentId))
			return this.remote!.file(agentId, mode, path, as, cursor);
		if (isLocalSubagentId(agentId)) {
			const { diff } = await this.childRead(
				agentId,
				mode,
				"user",
				path,
				cursor,
			);
			if (!diff) fail("not_found", `no recorded child edit to ${path}`);
			return diff;
		}
		if (cursor) fail("bad_cursor", "Only child changes have older windows");
		const agent = this.agent(agentId);
		const diff = agent.cwd
			? await readFileDiff(agent.cwd, mode, path, "user")
			: null;
		if (!diff) fail("not_found", `no change to ${path}`);
		return diff;
	}

	/**
	 * Live summaries while someone watches: re-read after the agent's
	 * activity (debounced) and on a slow poll; `fn` gets the first summary,
	 * then each one whose stamp moved. Returns the unsubscribe function.
	 */
	watch(
		agentId: string,
		mode: ChangesMode,
		fn: (s: ChangesSummary) => void,
		/** `pollMs`: this watch's re-read with no activity (default: the service's). */
		opts: { pollMs?: number } = {},
	): () => void {
		const child = this.homeChild(agentId);
		if (child)
			return this.watch(child, mode, (s) => fn({ ...s, agent: agentId }), opts);
		if (this.remoteId(agentId)) return this.remote!.watch(agentId, mode, fn);
		if (!isLocalSubagentId(agentId)) this.agent(agentId);
		let stopped = false;
		let running = false;
		let again = false;
		let last: string | null = null;
		let debounce: ReturnType<typeof setTimeout> | undefined;
		const run = async () => {
			if (stopped) return;
			if (running) {
				again = true;
				return;
			}
			running = true;
			try {
				const s = await this.summary(agentId, mode, undefined, "background");
				const stamp = `${s.stamp}:${s.hasChanges ?? ""}:${s.changesHistoryIncomplete ?? ""}`;
				if (!stopped && stamp !== last) {
					last = stamp;
					fn(s);
				}
			} catch {
				// The agent left: the viewer keeps its last answer.
			} finally {
				running = false;
				if (again && !stopped) {
					again = false;
					void run();
				}
			}
		};
		const poll = setInterval(() => void run(), opts.pollMs ?? this.pollMs);
		poll.unref?.();
		let offActivity: (() => void) | null = null;
		try {
			offActivity =
				this.activity?.(agentId, () => {
					clearTimeout(debounce);
					debounce = setTimeout(() => void run(), this.debounceMs);
					debounce.unref?.();
				}) ?? null;
		} catch {
			// No transcript to follow: the poll alone keeps it live.
		}
		void run();
		return () => {
			stopped = true;
			clearInterval(poll);
			clearTimeout(debounce);
			offActivity?.();
		};
	}
}
