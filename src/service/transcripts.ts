import { stat } from "node:fs/promises";
import { acpTranscript } from "../harnesses/acp-transcript.ts";
import { driverFor } from "../harnesses/index.ts";
import type { AgentChecklistItem, TaskProgress } from "../http/wire/agents.ts";
import { fail } from "../rpc.ts";
import { todos } from "../transcripts/describe.ts";
import { LiveHistory } from "../transcripts/live-history.ts";
import {
	type ResolvedTranscript,
	type TranscriptListener,
	TranscriptTailer,
} from "../transcripts/tailer.ts";
import type {
	MediaType,
	TranscriptEvent,
	TranscriptPage,
} from "../transcripts/types.ts";
import type { Agent } from "../types.ts";
import type { Principal } from "./caller.ts";
import { OPERATOR_ID } from "./caller.ts";
import type { OutgoingPreviews } from "./outgoing-previews.ts";
import { isLocalSubagentId, type RemoteTranscripts } from "./pool.ts";

export type TranscriptMissing = "unsupported" | "no_session" | "not_found";

export const TRANSCRIPT_MISSING: readonly TranscriptMissing[] = [
	"unsupported",
	"no_session",
	"not_found",
];

export interface TranscriptPageResult extends TranscriptPage {
	available: boolean;
	missing?: TranscriptMissing;
}

export function driverMissing(agent: Agent): TranscriptMissing {
	const support =
		agent.meta.acp === "1"
			? acpTranscript
			: driverFor(agent.harness)?.transcript;
	if (!support) return "unsupported";
	if (support.needsSession && !agent.sessionId) return "no_session";
	return "not_found";
}

export async function driverTranscript(
	agent: Agent,
): Promise<ResolvedTranscript | null> {
	const support =
		agent.meta.acp === "1"
			? acpTranscript
			: driverFor(agent.harness)?.transcript;
	const source = await support?.locate(agent);
	if (agent.status === "gone" && source?.kind === "file" && source.guess)
		return null;
	return support && source
		? {
				source,
				parse: support.parse,
				cwd: agent.cwd,
				...(support.turnFailed ? { turnFailed: support.turnFailed } : {}),
			}
		: null;
}

export function subagentMissing(agent: Agent): TranscriptMissing {
	const driver = driverFor(agent.harness);
	return driver?.subagents?.transcript || driver?.transcript
		? "not_found"
		: "unsupported";
}

export class Transcripts {
	private readonly histories = new WeakMap<Agent, LiveHistory>();
	private readonly checklists = new Map<string, AgentChecklistItem[]>();
	checklistVersion = 0;

	taskProgress(agentId: string): TaskProgress | undefined {
		const items = this.checklists.get(agentId);
		if (!items?.length) return undefined;
		const total = items.filter((i) => i.status !== "cancelled").length;
		if (!total) return undefined;
		const done = items.filter((i) => i.status === "done").length;
		return { done, total };
	}

	checklist(agentId: string): AgentChecklistItem[] | undefined {
		return this.checklists.get(agentId);
	}

	memory(agent: Agent) {
		let buffer = this.histories.get(agent);
		if (!buffer) {
			buffer = new LiveHistory();
			this.histories.set(agent, buffer);
		}
		return buffer;
	}
	readonly tailer: TranscriptTailer;
	private readonly previews?: OutgoingPreviews;
	private readonly onActivity?: (id: string, at: number) => void;
	private readonly onInput?: (
		agentId: string,
		messageId: string,
		attempt: number,
	) => void;
	private readonly lookup: (agentId: string) => Agent | undefined;
	remote: RemoteTranscripts | null = null;
	private readonly isHomeAddress: (id: string) => boolean;
	private remoteId(agentId: string): boolean {
		return (
			Boolean(this.remote) &&
			agentId.includes("/") &&
			!this.isHomeAddress(agentId) &&
			!isLocalSubagentId(agentId) &&
			!this.lookup(agentId)
		);
	}
	private readonly ensure: (agentId: string) => Promise<unknown>;
	private readonly missing: (agent: Agent) => TranscriptMissing;

	constructor(
		lookup: (agentId: string) => Agent | undefined,
		opts: {
			pollMs?: number;
			previews?: OutgoingPreviews;
			onActivity?: (id: string, at: number) => void;
			onInput?: (agentId: string, messageId: string, attempt: number) => void;
			resolveMs?: number;
			missing?: (agent: Agent) => TranscriptMissing;
			resolve?: (
				agent: Agent,
			) => ResolvedTranscript | null | Promise<ResolvedTranscript | null>;
			isHomeAddress?: (agentId: string) => boolean;
			ensure?: (agentId: string) => Promise<unknown>;
		} = {},
	) {
		this.lookup = lookup;
		this.previews = opts.previews;
		this.onActivity = opts.onActivity;
		this.onInput = opts.onInput;
		this.isHomeAddress = opts.isHomeAddress ?? (() => false);
		this.ensure = opts.ensure ?? (async () => {});
		const resolve = opts.resolve ?? driverTranscript;
		this.missing =
			opts.missing ?? (opts.resolve ? () => "not_found" : driverMissing);
		this.tailer = new TranscriptTailer({
			resolve: (id) => {
				const agent = this.lookup(id);
				if (agent?.meta.acpHistory === "provider" && agent.meta.acp === "1") {
					const history = this.memory(agent);
					return {
						source: {
							kind: "poll" as const,
							fetch: async (cursor: string | null) => history.page(cursor),
						},
						parse: () => [],
						cwd: agent.cwd,
					};
				}
				return agent ? resolve(agent) : null;
			},
			...(opts.pollMs ? { pollMs: opts.pollMs } : {}),
			...(opts.resolveMs ? { resolveMs: opts.resolveMs } : {}),
		});
	}

	private events(agentId: string, events: TranscriptEvent[], older = false) {
		let newest = 0;
		let latestTodos: AgentChecklistItem[] | null = null;
		for (const e of events) {
			if (!e.sidechain && e.role !== "system" && e.ts > newest) newest = e.ts;
			if (!e.sidechain) {
				const raw = e.checklist?.length
					? e.checklist
					: e.kind === "tool_call" && e.tool?.input
						? todos(e.tool.input)
						: null;
				if (raw?.length) {
					latestTodos = raw.slice(0, 20).map((t) => ({
						text: t.text,
						status: t.status,
					}));
				}
			}
		}
		if (latestTodos && !(older && this.checklists.has(agentId))) {
			this.checklists.set(agentId, latestTodos);
			this.checklistVersion++;
		}
		if (newest) this.onActivity?.(agentId, newest);

		const agent = this.lookup(agentId);
		if (agent && agent.meta.acp !== "1" && agent.meta.acpChild !== "1") {
			for (const event of events)
				if (
					(event.role === "user" || event.role === "peer") &&
					event.pulsar?.messageId
				)
					this.onInput?.(
						agentId,
						event.pulsar.messageId,
						event.pulsar.attempt ?? 1,
					);
		}
		return this.previews?.events(agentId, events) ?? events;
	}

	private agent(agentId: string): Agent {
		const agent = this.lookup(agentId);
		if (!agent) fail("not_found", `no agent ${agentId}`);
		return agent;
	}

	async stamp(agentId: string): Promise<string | null> {
		const r = await this.tailer.resolve(agentId);
		if (!r) return null;
		if (r.source.kind === "poll")
			return `poll:${Math.floor(Date.now() / 30_000)}`;
		try {
			const st = await stat(r.source.path);
			return `${st.size}:${st.mtimeMs}`;
		} catch {
			return null;
		}
	}

	async source(
		agentId: string,
		discover = false,
	): Promise<
		| {
				kind: "file";
				mtimeMs: number;
				path: string;
				size: number;
				identity: string;
				revision: string;
		  }
		| { kind: "poll" }
		| null
	> {
		if (discover && !this.lookup(agentId)) await this.ensure(agentId);
		const r = await this.tailer.resolve(agentId);
		if (!r) return null;
		if (r.source.kind === "poll") return { kind: "poll" };
		try {
			const st = await stat(r.source.path);
			return {
				kind: "file",
				mtimeMs: Math.trunc(st.mtimeMs),
				path: r.source.path,
				size: st.size,
				identity: `${st.dev}:${st.ino}`,
				revision: `${st.ctimeMs}:${st.size}`,
			};
		} catch {
			return null;
		}
	}

	async page(
		agentId: string,
		cursor?: string | null,
		as?: Principal,
	): Promise<TranscriptPageResult> {
		if (this.remoteId(agentId))
			return this.remote!.page(agentId, cursor ?? null, as);
		if (agentId === OPERATOR_ID)
			return {
				events: [],
				cursor: null,
				available: false,
				missing: "unsupported",
			};
		if (!this.lookup(agentId)) await this.ensure(agentId);
		const agent = this.agent(agentId);
		await this.tailer.ready(agentId);
		let page: TranscriptPage | null;
		try {
			page = await this.tailer.read(agentId, cursor);
		} catch (e) {
			if (e instanceof RangeError) fail("bad_cursor", e.message);
			throw e;
		}
		return page
			? {
					...page,
					events: this.events(agent.id, page.events, !!cursor),
					available: true,
				}
			: {
					events: [],
					cursor: null,
					available: false,
					missing: this.missing(agent),
				};
	}

	async image(
		agentId: string,
		imageId: string,
		as?: Principal,
	): Promise<{ mediaType: MediaType; data: Buffer }> {
		if (this.remoteId(agentId)) return this.remote!.image(agentId, imageId, as);
		if (!this.lookup(agentId)) await this.ensure(agentId);
		const agent = this.agent(agentId);
		if (imageId.startsWith("outgoing:")) {
			const media = await this.previews?.read(agent.id, imageId);
			if (media) return media;
			fail("not_found", "No such outgoing attachment");
		}
		const r = await this.tailer.image(agentId, imageId);
		if (r.ok) return { mediaType: r.mediaType, data: r.data };
		if (r.reason === "too_large")
			fail("too_large", "the image is over 10 MB (a PDF: over 32 MB)");
		if (r.reason === "unsupported")
			fail(
				"unsupported_media",
				"only PNG, JPEG, GIF and WebP images and PDFs are served",
			);
		fail("not_found", `no image ${imageId}`);
	}

	subscribe(agentId: string, fn: TranscriptListener): () => void {
		if (this.remoteId(agentId)) return this.remote!.subscribe(agentId, fn);
		const listener: TranscriptListener = (events) =>
			fn(this.events(this.lookup(agentId)?.id ?? agentId, events));
		if (!this.lookup(agentId)) {
			let off: (() => void) | null = null;
			let closed = false;
			void this.ensure(agentId)
				.then(() => {
					if (!closed && this.lookup(agentId))
						off = this.tailer.subscribe(agentId, listener);
				})
				.catch(() => {});
			return () => {
				closed = true;
				off?.();
			};
		}
		this.agent(agentId);
		return this.tailer.subscribe(agentId, listener);
	}

	ready(agentId: string): Promise<void> {
		return this.tailer.ready(agentId);
	}

	close() {
		this.tailer.close();
	}
}
