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
	term: string;
}

export interface Facet {
	values: FacetValue[];
	more: number;
}

export type FacetsResponse =
	| ({ total: number; facet: FacetKey } & Facet)
	| { total: number; facets: Record<FacetKey, Facet> };

export interface SearchResponse {
	machines: { id: string; machineId: string; name: string; agents: number }[];
	projects: { id: string; name: string; agents: number; machines: number }[];
	agents: AgentRow[];
	tags: { tag: string; count: number; term: string }[];
}

export type MessageHitRole = "user" | "agent" | "peer" | "tool" | "system";

export interface MessageHit {
	agentId: string;
	eventId: string;
	ts: number;
	role: MessageHitRole;
	from?: string;
	snippet: string;
	marks: [number, number][];
	cursor: string | null;
	score: number;
}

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
	nextCursor?: string;
	agents: AgentRow[];
	savedLimited?: boolean;
	savedCoverage?: SavedSearchCoverage[];
	partial?: true;
	missing?: string[];
}

export interface SendRequest {
	forwardRefs?: string[];
	imageRefs?: string[];
	to?: string;
	ids?: string[];
	body?: string;
	priority?: Priority;
	expectReply?: boolean;
	dryRun?: boolean;
	resolveToken?: string;
	viaParent?: boolean;
	/** Idempotency token for operator retries within 10 minutes (ignored on dryRun). */
	clientId?: string;
}

export interface MachineCount {
	machineId: string;
	machine: string;
	count: number;
}

export interface DryRun {
	dryRun: true;
	count: number;
	machines: number;
	breakdown: MachineCount[];
	totals: Record<Wake, number>;
	resolveToken: string;
	expiresAt: number;
	preview: AgentRow[];
}

export interface ReceiptRow extends Receipt {
	machineId: string;
	machine: string;
	harness?: string;
	reply?: string;
}

export interface SendDone {
	dryRun: false;
	message: Message;
	count: number;
	totals: Partial<Record<ReceiptState, number>>;
	receipts: ReceiptRow[];
}

export type SendResponse = DryRun | SendDone;

export type ReconfirmCode = "confirm" | "drift" | "stale_token";

export interface ReceiptsPage {
	message: Message;
	totals: Partial<Record<ReceiptState, number>>;
	items: ReceiptRow[];
	total: number;
	replies: DeliveredMessage[];
	nextCursor: string | null;
}

export interface TranscriptPage extends TranscriptPageBase {
	available: boolean;
	missing?: "unsupported" | "no_session" | "not_found";
}
