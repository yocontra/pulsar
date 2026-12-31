export const PROTOCOL_VERSION = 1;

export const FED_PROTOCOL: [number, number] = [1, 1];

export type Harness = string;

export const MAX_BLOCK_SECONDS = 1800;

export type AgentStatus = "busy" | "idle" | "unknown" | "gone";
export type InboundPolicy = "accept" | "replies" | "hold" | "refuse";
export type Priority = "urgent" | "normal" | "fyi";

// Choose a host delivery path without changing the message's stored priority.
export const deliverNow = (priority: Priority, idle: boolean) =>
	priority === "urgent" || (priority === "normal" && idle);

export interface HitlChoiceOption {
	id: string;
	label: string;
	description?: string;
	recommended?: boolean;
}

export interface HitlChoicesPayload {
	kind: "choices";
	title?: string;
	options: HitlChoiceOption[];
	multi?: boolean;
	allowCustom?: boolean;
}

export interface HitlVisualPayload {
	kind: "visual";
	title?: string;
	format: "html" | "svg" | "markdown";
	content: string;
}

export interface HitlSecretPayload {
	kind: "secret";
	title?: string;
	name: string;
	reason?: string;
	envVar?: string;
	ttlSec?: number;
}

export type HitlPayload =
	| HitlChoicesPayload
	| HitlVisualPayload
	| HitlSecretPayload;

type Reach = "push" | "pull";

export type AppStatus =
	| { state: "off" }
	| { state: "starting"; mode?: "local" | "remote" }
	| {
			state: "serving";
			url: string;
			hosts: string[];
			mode?: "local" | "remote";
	  }
	| { state: "error"; error: string; mode: "local" }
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
	meta: Record<string, string>;
}

export function isFolderGuess(agent: Agent): boolean {
	return agent.meta.sessionFrom === "folder" && !agent.registered;
}

export type PublicAgent = Omit<Agent, "meta"> & {
	conversationTitle?: string;
	sessionFrom?: "folder";
	activitySource?: "self" | "tool";
	handedOffTo?: string | null;
	rollingSummary?: string;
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
	// An older peer sends this for nacked, expired, dead and withdrawn.
	"failed",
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
	nativeHostToken?: string;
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

export type Principal =
	| { kind: "agent"; agentId: string }
	| { kind: "terminal" }
	| {
			kind: "human";
			login: string;
			node: string;
			nodeId?: string;
			name?: string;
			os?: string;
			verified?: boolean;
	  }
	| { kind: "peer"; machineId: string; node: string };

export interface ProviderDelivery {
	threadId: string;
	inputId: string;
}
