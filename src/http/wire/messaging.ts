import type { TranscriptPage as TranscriptPageBase } from "../../transcripts/types.ts";
import type {
	DeliveredMessage,
	Message,
	Priority,
	Receipt,
	ReceiptState,
} from "../../types.ts";
import type { AgentRow, Wake } from "./agents.ts";

export type FacetKey =
	| "machine"
	| "project"
	| "harness"
	| "model"
	| "branch"
	| "status"
	| "pr"
	| "role"
	| "tag";

export interface FacetValue {
	value: string;
	count: number;
	/** The selector term that picks this value. */
	term: string;
}

export interface Facet {
	values: FacetValue[];
	/** Values beyond `top`. */
	more: number;
}

/** `GET /facets?facet=`: one facet. Without `facet`: `facets` holds all of them. */
export type FacetsResponse =
	| ({ total: number; facet: FacetKey } & Facet)
	| { total: number; facets: Record<FacetKey, Facet> };

/** `GET /search`. */
export interface SearchResponse {
	machines: { id: string; machineId: string; name: string; agents: number }[];
	projects: { id: string; name: string; agents: number; machines: number }[];
	agents: AgentRow[];
	tags: { tag: string; count: number; term: string }[];
}

/** Who wrote a message hit: the operator, the agent, another agent, a tool call's title, or a system notice. */
export type MessageHitRole = "user" | "agent" | "peer" | "tool" | "system";

/** One transcript event that matched `GET /search/messages`. */
export interface MessageHit {
	/** The agent (a pool address for another machine's agent). */
	agentId: string;
	/** The event's id in the agent's transcript. */
	eventId: string;
	/** When it was written (ms). */
	ts: number;
	role: MessageHitRole;
	/** Who sent a peer message. */
	from?: string;
	/** Plain text around the match; mark `marks` ([start, end) into it) yourself. */
	snippet: string;
	marks: [number, number][];
	/** A transcript page cursor whose page holds the event; null: one of the newest pages. */
	cursor: string | null;
	/** Higher first; comparable across machines. */
	score: number;
}

/**
 * `GET /search/messages?q=`: transcript messages with every word of `q` (the
 * last word may be a prefix). Needs a word of at least 3 letters, else no
 * hits. `agents` has a row for every agent a hit names. With `agent=<id>`
 * (the find bar): only that agent's hits, oldest first, up to `limit` (200),
 * searched on its home machine.
 */
export type SavedSearchStatus =
	| "complete"
	| "more"
	| "partial"
	| "unavailable"
	| "unsupported"
	| "disabled";

export interface SavedSearchCoverage {
	machineId: string;
	machine: string;
	status: SavedSearchStatus;
}

export interface MessageSearchResponse {
	q: string;
	hits: MessageHit[];
	/** Same child and query, next range of older transcript. Presence means search is incomplete. */
	nextCursor?: string;
	agents: AgentRow[];
	/** Recent saved message search did not cover all saved transcripts. */
	savedLimited?: boolean;
	/** Coverage of the current saved search across machine archives. */
	savedCoverage?: SavedSearchCoverage[];
	/** Machines that did not answer in time. */
	partial?: true;
	missing?: string[];
}

/** `POST /send`: `to` (a selector) or `ids` (agent ids), not both. */
export interface SendRequest {
	/** Signed path-only uploads for one exact child through its parent. */
	forwardRefs?: string[];
	/** Completed image uploads for the single addressed session. */
	imageRefs?: string[];
	to?: string;
	ids?: string[];
	body?: string;
	priority?: Priority;
	expectReply?: boolean;
	dryRun?: boolean;
	resolveToken?: string;
	/**
	 * Sending to one subagent (`ids: [<subagent id>]`) that can't receive
	 * messages: send it to its parent instead, naming the subagent (the
	 * subagent's `messaging.note` says so). Without it such a send is
	 * refused with `subagent_unreachable`.
	 */
	viaParent?: boolean;
	/**
	 * A client-chosen id for this send (the app's optimistic line). A real
	 * send repeated with the same `clientId` by the same user within 10
	 * minutes is not sent again: it returns the first send's result. A
	 * retry after a lost response therefore never sends twice. Ignored on a
	 * dry run.
	 */
	clientId?: string;
}

/** Recipients per machine, for the confirmation dialog. */
export interface MachineCount {
	machineId: string;
	machine: string;
	count: number;
}

/** A dry run: who would get it and how. Also the body of a `/send` 409. */
export interface DryRun {
	dryRun: true;
	count: number;
	machines: number;
	breakdown: MachineCount[];
	/** Predicted outcome per recipient, by wake state. */
	totals: Record<Wake, number>;
	/** Pass back on the real send; refused (409) if the match drifted. */
	resolveToken: string;
	expiresAt: number;
	/** The first recipients. */
	preview: AgentRow[];
}

/** One recipient's receipt, with where it runs and its reply. */
export interface ReceiptRow extends Receipt {
	machineId: string;
	machine: string;
	/** The recipient's harness, for its avatar (absent from older daemons). */
	harness?: string;
	/** The reply's text once the agent answered this message. */
	reply?: string;
}

/** A real send. */
export interface SendDone {
	dryRun: false;
	message: Message;
	count: number;
	totals: Partial<Record<ReceiptState, number>>;
	/** The first receipts; page the rest with `GET /messages/:id/receipts`. */
	receipts: ReceiptRow[];
}

export type SendResponse = DryRun | SendDone;

/** 409 codes from `POST /send`; each body carries a fresh dry run. */
export type ReconfirmCode = "confirm" | "drift" | "stale_token";

/** `GET /messages/:id/receipts` (also the `receipts` SSE payload). */
export interface ReceiptsPage {
	message: Message;
	totals: Partial<Record<ReceiptState, number>>;
	items: ReceiptRow[];
	total: number;
	replies: DeliveredMessage[];
	nextCursor: string | null;
}

/**
 * `GET /agents/:id/transcript?cursor=`: newest page first; pass `cursor` back
 * for older events, null once the start is reached. `available: false` means
 * no transcript was found, and `missing` says why: `unsupported` (the
 * harness keeps none: final), `no_session` (no session id yet) or
 * `not_found` (no file yet: it shows once found; ask again).
 */
export interface TranscriptPage extends TranscriptPageBase {
	available: boolean;
	missing?: "unsupported" | "no_session" | "not_found";
}
