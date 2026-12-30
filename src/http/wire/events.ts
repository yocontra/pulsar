import type {
	AgentRow,
	AgentSort,
	SubagentRow,
	TranscriptEvent,
	TreeGroup,
	TreeNode,
	TreeSort,
	Wake,
} from "./agents.ts";
import type {
	Approval,
	AttentionList,
	SecurityNotice,
	TurnKind,
} from "./auth-push.ts";
import type {
	RoomMessageInfo,
	ScheduleRunStatus,
	SessionChatMessage,
	SessionElevationInfo,
	SessionViewerInfo,
	WatcherRunStatus,
} from "./collab.ts";
import type { ReceiptsPage } from "./messaging.ts";
import type { LimitWarning, QueueList } from "./ops.ts";
import type { ChangesSummary, LaunchState } from "./workspace.ts";

export type ListUpdate<T> =
	| { full: true; items: T[]; total: number }
	| {
			full: false;
			items: T[];
			removed: string[];
			order: string[];
			total: number;
	  };

export interface ServerEvents {
	sessionRekey: { from: string; to: string };
	sessionNotice: {
		agentId: string;
		severity: "info" | "warning" | "error";
		title: string;
		description?: string;
	};
	ready: { streamId: string; bootId: string; resumed: boolean };
	notify: {
		kind: TurnKind;
		agentId: string;
		at: number;
		title?: string;
		body?: string;
	};
	limit: LimitWarning;
	gap: {
		reason: "expired" | "overflow";
		topic?: "transcript" | "changes";
		agent?: string;
	};
	attention: AttentionList & { full: boolean };
	tree: ListUpdate<TreeNode> & {
		group: TreeGroup;
		filter: string;
		sort?: TreeSort;
	};
	children: ListUpdate<TreeNode> & {
		nodeId: string;
		filter: string;
		sort?: TreeSort;
	};
	agent: { id: string; agent: AgentRow | null; full: boolean };
	query: {
		selector: string;
		total: number;
		machines: number;
		totals: Record<Wake, number>;
		full: boolean;
	};
	results: {
		selector: string;
		sort: AgentSort;
		offset: number;
		limit: number;
		items: AgentRow[];
		total: number;
		machines: number;
		full: boolean;
	};
	receipts: { messageId: string; full: boolean } & (
		| ReceiptsPage
		| { missing: true }
	);
	transcript: { agent: string; events: TranscriptEvent[] };
	changes: ChangesSummary;
	approval: { approval: Approval };
	security: SecurityNotice;
	subagents: ListUpdate<SubagentRow> & { agentId: string };
	launch: LaunchState;
	queue: QueueList;
	usage: { at: number };
	git: { agentId: string };
	machines: { at: number };
	room: {
		slug: string;
		action: "created" | "updated" | "message" | "member" | "archived";
		message?: RoomMessageInfo;
		seq?: number;
	};
	lane: {
		slug: string;
		action: "created" | "updated" | "task" | "archived";
		taskId?: string;
	};
	schedule: {
		id: string;
		action: "created" | "updated" | "paused" | "resumed" | "deleted" | "ran";
		status?: ScheduleRunStatus;
	};
	hitl: {
		id: string;
		agentId: string;
		action: "created" | "answered" | "dismissed";
	};
	guardrails: {
		action: "updated";
	};
	watcher: {
		id: string;
		action: "created" | "updated" | "paused" | "resumed" | "deleted" | "fired";
		status?: WatcherRunStatus;
	};
	presence: {
		session: string;
		viewers: SessionViewerInfo[];
	};
	sessionChat: {
		session: string;
		message: SessionChatMessage;
	};
	elevation: {
		session: string;
		action: "requested" | "approved" | "revoked";
		elevation?: SessionElevationInfo;
	};
	pluginErrors: {
		pluginId: string;
		message: string;
		stack?: string;
		at: number;
	};
}

export type ServerEventName = keyof ServerEvents;

export type ServerEvent = {
	[K in ServerEventName]: { type: K; data: ServerEvents[K] };
}[ServerEventName];
