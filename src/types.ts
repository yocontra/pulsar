/** Wire protocol version. Bump on any breaking change to daemon RPC. */
export const PROTOCOL_VERSION = 1;

export type Harness = string;

/** Longest an `ask` or `wait` call may block; harness tool timeouts must exceed it. */
export const MAX_BLOCK_SECONDS = 1800;

export type AgentStatus = "busy" | "idle" | "unknown" | "gone";
export type InboundPolicy = "accept" | "hold" | "refuse";
export type Priority = "urgent" | "normal" | "fyi";
export type HitlPayload = import("./http/wire.ts").HitlPayload;

type Reach = "push" | "pull";

export type AppStatus =
	| { state: "off" }
	| { state: "starting" }
	| { state: "serving"; url: string; hosts: string[] }
	| {
			state: "retrying";
			error: string;
			tailscale: boolean;
			attempt: number;
			since: number;
			retryAt: number;
	  };

export interface SessionCapabilities {
	surface: "attached" | "managed-acp";
	host?: string;
	inbox: boolean;
	wake: boolean;
	childWake?: boolean;
	steer?: boolean;
	stop: boolean;
	status: boolean;
	transcript: boolean;
	subagents: boolean;
	resume?: boolean;
	controlsRevision?: string;
	modes?: boolean;
	commands?: boolean;
	skills?: boolean;
	approvals?: boolean;
	questions?: boolean;
	attachments?: boolean;
	usage?: boolean;
}

export interface Agent {
	shared?: boolean;
	sharedRevision?: number;
	capabilities?: SessionCapabilities;
	id: string;
	name: string;
	harness: Harness;
	sessionId: string | null;
	pid: number | null;
	cwd: string | null;
	project: string | null;
	branch: string | null;
	repoUrl?: string | null;
	machine?: string;
	tags: string[];
	status: AgentStatus;
	model: string | null;
	activity: string | null;
	inbound: InboundPolicy;
	registered: boolean;
	reach: Reach;
	lastSeen: number;
	createdAt: number;
	/** Adapter data (e.g. Claude socket path); never returned to agents. */
	meta: Record<string, string>;
}

/** A session the scanner only guessed (`meta.sessionFrom = "folder"`) that has not connected itself. */
export function isFolderGuess(agent: Agent): boolean {
	return agent.meta.sessionFrom === "folder" && !agent.registered;
}

export type PublicAgent = Omit<Agent, "meta"> & {
	conversationTitle?: string;
	sessionFrom?: "folder";
	activitySource?: "self" | "tool";
	handedOffTo?: string | null;
	rollingSummary?: string;
	/** Daemon-level YOLO auto-approve is enabled for this session. */
	yolo?: boolean;
};

export interface Message {
	imageRefs?: string[];
	payload?: HitlPayload;
	id: string;
	threadId: string;
	fromId: string;
	fromName: string;
	to: string;
	body: string;
	priority: Priority;
	replyTo: string | null;
	expectReply: boolean;
	createdAt: number;
	/** 0/absent: untracked; 1: restart redelivery only; 2: full ack/lease/dead-letter tracking. */
	tracked?: 0 | 1 | 2;
}

export type ReceiptState =
	| "queued"
	| "sent"
	| "delivered"
	| "read"
	| "replied"
	| "held"
	| "refused"
	| "failed"
	| "acked"
	| "done"
	| "nacked"
	| "unknown"
	| "expired"
	| "dead"
	| "withdrawn";

export const RECEIPT_STATES: readonly ReceiptState[] = [
	"queued",
	"sent",
	"delivered",
	"read",
	"replied",
	"held",
	"refused",
	"failed",
	"acked",
	"done",
	"nacked",
	"unknown",
	"expired",
	"dead",
	"withdrawn",
];

export const CLOSED_REQUEST_STATES: ReadonlySet<ReceiptState> = new Set([
	"done",
	"nacked",
	"expired",
	"dead",
	"withdrawn",
	"refused",
]);

export const FINAL_STATES: ReadonlySet<ReceiptState> = new Set([
	...CLOSED_REQUEST_STATES,
	"replied",
	"unknown",
]);

export interface Receipt {
	orderedDone?: true;
	messageId: string;
	agentId: string;
	agentName: string;
	state: ReceiptState;
	via: string | null;
	detail: string | null;
	updatedAt: number;
	attempt?: number;
	result?: string | null;
}

export interface Registration {
	harness: Harness;
	sessionId: string | null;
	pid: number | null;
	cwd: string | null;
	project: string | null;
	branch: string | null;
	tags: string[];
	name?: string;
	model?: string | null;
	meta?: Record<string, string>;
	role: "mcp" | "extension" | "cli" | "wake";
	capabilities?: string[];
	/** Private nonce shared only by the native MCP host's per-conversation connections. */
	nativeHostToken?: string;
	/** Session id surviving restarts when agent id is pid-based (pi/omp). */
	resumeKey?: string;
	sessionFile?: string;
	subagent?: { file: string; key: string; sessionId?: string };
}

export interface DeliveredMessage extends Message {
	attempt?: number;
	maxAttempts?: number;
	pushed?: boolean;
	from: {
		id: string;
		name: string;
		harness: Harness;
		project: string | null;
	};
}
