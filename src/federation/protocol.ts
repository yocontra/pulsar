import type { HostedPageProvider, HostedProvider } from "../hosted/wire.ts";
import type {
	Approval,
	ApprovalDecision,
	ChangesMode,
	NeedsYou,
	SubagentCounts,
	TurnKind,
	TurnSummary,
	UsagePeriod,
	Wake,
} from "../http/wire.ts";
import type { ChildStatus } from "../service/child-status.ts";
import {
	FED_PROTOCOL,
	type Message,
	type PublicAgent,
	type Receipt,
	type ReceiptState,
} from "../types.ts";

import { clean } from "../util.ts";

export { clean, FED_PROTOCOL };

export const MAX_BATCH_BYTES = 8 * 1024 * 1024;
export const MAX_BATCH_FRAMES = 500;

export const FED_HEADER = "x-pulsar-fed";

export const FED_PORT_HEADER = "x-pulsar-fed-port";

export const DEFAULT_FED_PORT = 7337;

export const OLD_NODE = new Set(["unsupported", "bad_request"]);

export interface FedHello {
	fedProtocol: [number, number];
	features: string[];
	pulsarVersion: string;
	machineId: string;
	name: string;
	port?: number;
}

function validPort(v: unknown): number | undefined {
	return Number.isInteger(v) && (v as number) > 0 && (v as number) < 65536
		? (v as number)
		: undefined;
}

export function parseHello(
	raw: unknown,
	fallbackName: string,
): FedHello | null {
	if (!raw || typeof raw !== "object") return null;
	const h = raw as Record<string, unknown>;
	const range = protocolRange(h.fedProtocol);
	if (
		!range ||
		typeof h.machineId !== "string" ||
		!/^[\w.-]{1,100}$/.test(h.machineId) ||
		typeof h.name !== "string"
	)
		return null;
	const port = validPort(h.port);
	return {
		fedProtocol: range,
		features: Array.isArray(h.features) ? h.features.map(String) : [],
		pulsarVersion: clean(String(h.pulsarVersion ?? ""), 40),
		machineId: h.machineId,
		name: clean(h.name, 100) || fallbackName,
		...(port ? { port } : {}),
	};
}

export function portOf(v: string | null | undefined): number | undefined {
	return v ? validPort(Number(v)) : undefined;
}

export interface Digest {
	machineId: string;
	bootId: string;
	seq: number;
	agentCount: number;
}

export interface FedAgent
	extends Omit<PublicAgent, "pid" | "sessionId" | "cwd"> {
	needsYou: NeedsYou | null;
	statusSince?: number;
	wake: Wake;
	hasTranscript: boolean;
	canStop?: boolean;
	subagents?: SubagentCounts;
	childStatuses?: ChildStatus[];
	approvals?: Approval[];
	turn?: {
		kind: TurnKind;
		at: number;
		summary?: TurnSummary;
		conversation?: string;
	};
	catchUpConversation?: string;
}

export type FedSender =
	| {
			kind: "agent";
			id: string;
			name: string;
			harness: string;
			project: string | null;
	  }
	| { kind: "user"; login: string; node: string };

export interface FedReceipt {
	orderedDone?: true;
	agentId: string;
	agentName: string;
	state: ReceiptState;
	via: string | null;
	detail: string | null;
	updatedAt: number;
	attempt?: number;
	result?: string | null;
}

export const SHARED_SESSIONS = "shared-sessions-v1";
export const REPLY_REFS = "reply-refs";
export const RECEIPTS2 = "receipts2";
export const UNKNOWN_RECEIPTS = "unknown-receipts";
export const SAVED_MESSAGE_SEARCH = "saved-message-search";
export const PROJECT_OVERLAPS = "project-overlaps";

export const FED_FEATURES = [
	"registry",
	"deliver",
	"receipts",
	"transcripts",
	"saved-sessions",
	"stop",
	RECEIPTS2,
	REPLY_REFS,
	SHARED_SESSIONS,
	UNKNOWN_RECEIPTS,
	SAVED_MESSAGE_SEARCH,
	PROJECT_OVERLAPS,
];

// The state that a peer can read. Peers without receipts2 know fewer states.
//@ verify
//@ ensures !unknown ==> \result !== "unknown"
//@ ensures !receipts2 ==> \result !== "acked" && \result !== "done" && \result !== "nacked" && \result !== "expired" && \result !== "dead" && \result !== "withdrawn"
//@ ensures receipts2 && state !== "unknown" ==> \result === state
//@ ensures state === "queued" || state === "sent" || state === "delivered" || state === "read" || state === "replied" || state === "held" ==> \result === state
//@ ensures state === "nacked" || state === "expired" || state === "dead" || state === "withdrawn" || state === "failed" || state === "refused" || (state === "unknown" && !unknown) ==> \result === "failed" || \result === "refused" || (receipts2 && (\result === "nacked" || \result === state))
function peerState(
	state: ReceiptState,
	receipts2: boolean,
	unknown: boolean,
): ReceiptState {
	if (state === "unknown" && !unknown) return receipts2 ? "nacked" : "refused";
	if (receipts2) return state;
	switch (state) {
		case "acked":
			return "read";
		case "done":
			return "replied";
		case "nacked":
		case "expired":
		case "dead":
		case "withdrawn":
			return "failed";
		default:
			return state;
	}
}

export function fedReceipt(
	r: Receipt,
	receipts2: boolean,
	unknown = false,
): FedReceipt {
	const base = {
		agentId: r.agentId,
		agentName: r.agentName,
		via: r.via,
		detail: r.detail,
		updatedAt: r.updatedAt,
	};
	const state = peerState(r.state, receipts2, unknown);
	if (!receipts2) return { ...base, state };
	return {
		...base,
		state,
		...(state === "done" && { orderedDone: true as const }),
		attempt: r.attempt ?? 1,
		result: r.result ?? null,
	};
}

export type FedAction =
	| { op: "project.overlaps"; project: string; limit: number }
	| { op: "sessions.saved"; q: string }
	| { op: "search.saved"; q: string; limit: number; cursor?: string }
	| { op: "sessions.detail"; agent: string }
	| { op: "transcript.page"; agent: string; cursor: string | null }
	| { op: "transcript.image"; agent: string; imageId: string }
	| {
			op: "subagents.list";
			agent: string;
			key?: string;
			includeOlder?: boolean;
	  }
	| { op: "changes.summary"; cursor?: string; agent: string; mode: ChangesMode }
	| {
			op: "changes.file";
			cursor?: string;
			agent: string;
			mode: ChangesMode;
			path: string;
	  }
	| { op: "agents.inspect"; agent: string; input: Record<string, unknown> }
	| {
			op: "agents.inspect.part";
			agent: string;
			token: string;
			name: string;
			offset: number;
	  }
	| { op: "git.read"; agent: string; what: "status" | "pr" }
	| { op: "issue.read"; agent: string }
	| { op: "git.review"; agent: string; path?: string }
	| { op: "ask"; question: string; selector?: string }
	| {
			op: "search.messages";
			q: string;
			limit: number;
			agent?: string;
			cursor?: string;
	  }
	| {
			op: "approval.options";
			id: string;
			decision: ApprovalDecision;
			note?: string;
			answer?: unknown;
	  }
	| {
			op: "approval.decide";
			id: string;
			decision: ApprovalDecision;
			note: string | null;
			assertion: unknown;
			answer?: unknown;
	  }
	| {
			op: "attachments.chunk";
			agent: string;
			upload: string;
			index: number;
			offset: number;
			data: string;
			resume?: boolean;
	  }
	| { op: "attachments.progress"; agent: string; upload: string; index: number }
	| {
			op: "attachments.forward";
			agent: string;
			child: string;
			refs: string[];
			session?: string;
	  }
	| { op: "files.search"; agent: string; q: string }
	| { op: "controls.read"; agent: string; what: "modes" | "commands" }
	| { op: "files.tree"; agent: string; path: string }
	| {
			op: "files.read";
			agent: string;
			path: string;
			raw?: boolean;
			reveal?: boolean;
	  }
	| { op: "stop.options"; agent: string }
	| { op: "stop"; agent: string; assertion: unknown }
	| {
			op: "acting.options";
			name: string;
			agent: string | null;
			params: unknown;
	  }
	| {
			op: "acting.run";
			name: string;
			agent: string | null;
			params: unknown;
			assertion: unknown;
	  }
	| { op: "queue.list"; agent: string }
	| {
			op: "queue.act";
			agent: string;
			messageId: string;
			action: "withdraw" | "promote" | "edit";
			body?: string;
	  }
	| { op: "hosted.list"; fresh?: boolean }
	| { op: "hosted.older"; provider: HostedPageProvider; cursor: string }
	| { op: "hosted.detail"; provider: HostedProvider; id: string }
	| { op: "usage.rows"; period: UsagePeriod; tz: number }
	| { op: "usage.agent"; agent: string }
	| { op: "launch.status"; id: string }
	| { op: "launch.receipt"; nonce: string }
	| { op: "launch.options" }
	| { op: "launch.refs"; cwd: string }
	| { op: "diag.read"; fresh?: boolean }
	| { op: "terminal.list" }
	| { op: "terminal.poll"; termId: string; cursor: number }
	| { op: "terminal.write"; termId: string; data: string }
	| { op: "terminal.resize"; termId: string; cols: number; rows: number }
	| { op: "terminal.close"; termId: string };

export type UpFrame =
	| { type: "digest"; digest: Digest }
	| {
			type: "deliver";
			message: Message;
			targets: string[];
			replyRefs?: Record<string, string>;
			replyProof?: string;
			targetRevisions?: Record<string, number>;
			from: FedSender;
	  }
	| { type: "receipts"; messageId: string; receipts: FedReceipt[] }
	| { type: "act"; as: FedOrigin; action: FedAction };

export interface FedOrigin {
	kind: "user" | "agent" | "operator";
	login?: string;
	node: string;
}

export type FrameResult =
	| ({ ok: true } & Record<string, unknown>)
	// `said`: `message` is a sentence that the answering machine wrote for the
	// person. Older machines do not send it.
	| { ok: false; code: string; message: string; said?: true };

//@ verify
//@ requires ours.length === 2 && theirs.length === 2
//@ ensures \result === null <==> !(ours[0] <= ours[1] && theirs[0] <= theirs[1] && ours[0] <= theirs[1] && theirs[0] <= ours[1])
//@ ensures \result !== null ==> ours[0] <= \result && \result <= ours[1] && theirs[0] <= \result && \result <= theirs[1]
//@ ensures \result !== null ==> (\result === ours[1] || \result === theirs[1])
export function negotiate(
	ours: [number, number],
	theirs: [number, number],
): number | null {
	const hi = Math.min(ours[1], theirs[1]);
	const lo = Math.max(ours[0], theirs[0]);
	return hi >= lo ? hi : null;
}

export function protocolRange(v: unknown): [number, number] | null {
	if (!Array.isArray(v) || v.length !== 2) return null;
	const [a, b] = v;
	return Number.isInteger(a) && Number.isInteger(b) && a <= b
		? [a as number, b as number]
		: null;
}

export function jitter(ms: number) {
	return Math.round(ms * (0.8 + Math.random() * 0.4));
}
