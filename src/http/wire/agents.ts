import type { NoticeColor, TranscriptEvent } from "../../transcripts/types.ts";
import type {
	DeliveredMessage,
	Message,
	Priority,
	PublicAgent,
	Receipt,
	ReceiptState,
} from "../../types.ts";
import type { UserSessionInfo } from "./auth-push.ts";
import type { AgentLineage } from "./ops.ts";

export type {
	NoticeColor,
	ToolDetail,
	TranscriptImage,
	TranscriptKind,
	TranscriptNotice,
	TranscriptPush,
	TranscriptRole,
	TranscriptSubtype,
	TranscriptTool,
} from "../../transcripts/types.ts";
export type {
	DeliveredMessage,
	Message,
	Priority,
	PublicAgent,
	Receipt,
	ReceiptState,
	TranscriptEvent,
};

export type Wake = "wakes" | "inbox-only" | "held" | "refuses" | "queued";

export type AgentState = "needs-you" | "busy" | "idle" | "offline" | "unknown";

export interface NeedsYou {
	reason: "approval" | "asked" | "terminal";
	since: number;
	detail: string | null;
}

export interface ProjectEditOverlap {
	machine: string;
	path: string;
	agents: { id: string; name: string; event?: string }[];
}

export interface ProjectOverlaps {
	items: ProjectEditOverlap[];
	counterparts: ProjectEditOverlap[];
	skipped: number;
	linkedUnavailable?: string[];
}

export interface SavedSessionHit {
	machine?: string;
	id: string;
	name: string;
	harness: string;
	project: string | null;
	lastSeen: number;
}

export interface TaskProgress {
	done: number;
	total: number;
}

export interface AgentChecklistItem {
	text: string;
	status: "done" | "active" | "todo" | "cancelled";
}

export interface AgentChecklistSummary {
	agentId: string;
	agentName: string;
	harness: string;
	project: string | null;
	machine: string;
	state: AgentState;
	done: number;
	total: number;
	items: AgentChecklistItem[];
}

export interface AgentRow extends PublicAgent {
	archived?: boolean;
	openSessions?: { id: string; name: string }[];
	machineId: string;
	address: string;
	state: AgentState;
	stateSince: number;
	needsYou: NeedsYou | null;
	wake: Wake;
	hasTranscript: boolean;
	canStop: boolean;
	tmux?: string;
	subagents?: SubagentCounts;
	lineage?: AgentLineage | null;
	softArchived?: boolean;
	taskProgress?: TaskProgress;
}

export type SubagentState = "running" | "idle" | "done" | "unknown";

export type SubagentKind = "task" | "teammate" | "thread" | "session";

export interface SubagentCounts {
	total: number;
	running: number;
	waiting?: number;
	done?: number;
}

export interface SubagentMessaging {
	mode: "direct" | "parent";
	note: string;
}

export interface SubagentRow {
	codexTaskAddress?: string;
	cwd?: string | null;
	model?: string;
	conversationTitle?: string;
	id: string;
	parentId: string;
	name: string;
	harness: string;
	kind: SubagentKind;
	color: NoticeColor | null;
	agentType: string | null;
	description: string | null;
	state: SubagentState;
	needsYou?: boolean;
	startedAt: number;
	updatedAt: number;
	finishedAt: number | null;
	callId: string | null;
	parentSubId: string | null;
	hasTranscript: boolean;
	canStop?: boolean;
	archived?: true;
	canReadChanges?: true;
	parentMessagePath?: string;
	canSteer?: boolean;
	canCommands?: boolean;
	controlsRevision?: string;
	parentMessageRecipient?: string;
	canForwardAttachments?: true;
	piResumeSessionId?: string;
	messaging: SubagentMessaging;
}

export interface SubagentList {
	agentId: string;
	items: SubagentRow[];
	total: number;
	running: number;
}

export type InterruptResult =
	| "pending"
	| "interrupted"
	| "not-running"
	| "unsupported";

export interface StopResult {
	agentId: string;
	result: InterruptResult;
	via: string;
	detail?: string;
}

export type Link = "local" | "tailnet" | "asleep" | "daemon-down" | "upgrade";

export interface Rollup {
	unknown?: number;
	agents: number;
	needsYou: number;
	busy: number;
	idle: number;
	offline: number;
	lastActive: number | null;
}

export type TreeGroup = "machines" | "projects";

export type TreeSort = "needs" | "busy" | "recent" | "name";

export type AgentSort = "attention" | "recent" | "name" | "busy";

export interface TreeNode {
	id: string;
	kind: "machine" | "project" | "agent";
	label: string;
	selector: string;
	machineId: string | null;
	machine: string | null;
	project: string | null;
	link: Link | null;
	reason?: string;
	elsewhere?: number;
	rollup: Rollup | null;
	childCount: number;
	agent: AgentRow | null;
}

export interface Page<T> {
	items: T[];
	total: number;
	nextCursor: string | null;
}

export interface TreePage extends Page<TreeNode> {
	expanded?: Record<string, Page<TreeNode>>;
}

export interface AgentsPage extends Page<AgentRow> {
	machines: number;
	totals: Record<Wake, number>;
}

export type Feature =
	| "session-sharing"
	| "catch-up"
	| "tree"
	| "facets"
	| "send"
	| "events"
	| "transcripts"
	| "receipts"
	| "stop"
	| "approvals"
	| "push"
	| "subagents"
	| "hosted"
	| "usage"
	| "attachments"
	| "launch"
	| "git"
	| "issues"
	| "search"
	| "search-saved"
	| "prreview"
	| "diagnostics"
	| "rooms"
	| "lanes"
	| "hitl"
	| "guardrails";

export interface Hello {
	sharedAccess?: boolean;
	version: string;
	machineId: string;
	machine: string;
	fedProtocol: [number, number];
	features: Feature[];
	you?: { login: string; node: string; name?: string };
	appUrl: string;
	workers?: string[];
	machines: number;
	agents: number;
	firstRun: boolean;
	session?: UserSessionInfo | null;
	canSession?: boolean;
	persistSession?: boolean;
	webBuild?: string;
}
