import type {
	AgentRow,
	AgentSort,
	SubagentRow,
	TranscriptEvent,
	TreeGroup,
	TreeNode,
	Wake,
} from "./agents.ts";
import type {
	Approval,
	AttentionList,
	SecurityNotice,
	TurnKind,
} from "./auth-push.ts";
import type { RoomMessageInfo, ScheduleRunStatus } from "./collab.ts";
import type { ReceiptsPage } from "./messaging.ts";
import type { LimitWarning, QueueList } from "./ops.ts";
import type { ChangesSummary, LaunchState } from "./workspace.ts";

/**
 * List topics send `full: true` with every item first, then `full: false`
 * with only changed `items`, the `removed` ids and the new `order`.
 */
export type ListUpdate<T> =
	| { full: true; items: T[]; total: number }
	| {
			full: false;
			items: T[];
			removed: string[];
			order: string[];
			total: number;
	  };

/**
 * SSE on `GET /events`, as `event: <name>` + `data: <json>`. Event ids are
 * `<bootId>.<streamId>.<seq>`; resume with `Last-Event-ID`. `ready` comes
 * first; `gap` means replay is gone (refetch, or for a transcript, re-page).
 */
export interface ServerEvents {
	/** A live provisional chat acquired its verified conversation ID. */
	sessionRekey: { from: string; to: string };
	/** An ephemeral, provider-authored notice for an open conversation. */
	sessionNotice: {
		agentId: string;
		severity: "info" | "warning" | "error";
		title: string;
		description?: string;
	};
	ready: { streamId: string; bootId: string; resumed: boolean };
	/**
	 * An agent the operator recently started, messaged or opened finished
	 * its turn or stopped with an error (the in-app toast and sound).
	 */
	notify: {
		kind: TurnKind;
		agentId: string;
		at: number;
		/** The notification's title and body (absent from older daemons). */
		title?: string;
		body?: string;
	};
	/** A plan usage limit passed a warning threshold or was reached. */
	limit: LimitWarning;
	gap: {
		reason: "expired" | "overflow";
		topic?: "transcript" | "changes";
		agent?: string;
	};
	attention: AttentionList & { full: boolean };
	tree: ListUpdate<TreeNode> & { group: TreeGroup; filter: string };
	children: ListUpdate<TreeNode> & { nodeId: string; filter: string };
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
	/** `missing`: not one of the user's sends (or gone). */
	receipts: { messageId: string; full: boolean } & (
		| ReceiptsPage
		| { missing: true }
	);
	transcript: { agent: string; events: TranscriptEvent[] };
	/** The open changes viewer's worktree changed (the new summary). */
	changes: ChangesSummary;
	/** An approval appeared or changed (sent at once; also in `attention`). */
	approval: { approval: Approval };
	/** A passkey was added or removed, or an enrollment code was created. */
	security: SecurityNotice;
	/** An agent's subagents (a `subagents` subscription), as list updates. */
	subagents: ListUpdate<SubagentRow> & { agentId: string };
	/** A launch started from the app moved on (sent at once to every stream). */
	launch: LaunchState;
	/** An agent's queue (a `queue` subscription): messages not yet in its conversation. */
	queue: QueueList;
	/**
	 * This machine's usage scanner stored new session lines (sent at once
	 * to every stream): re-read `GET /usage` and agents' usage.
	 */
	usage: { at: number };
	/**
	 * An agent's git state moved: its branch or PR (every stream), or its
	 * worktree, HEAD or upstream (a `git` subscription). Re-read its git
	 * status, PR and review.
	 */
	git: { agentId: string };
	/**
	 * A machine joined or left the pool, or changed its Pulsar version
	 * (sent at once to every stream): diagnostics run again.
	 */
	machines: { at: number };
	/** A bus room (`room:<slug>`) or swarm board was created, updated, or received a message. */
	room: {
		slug: string;
		action: "created" | "updated" | "message" | "member" | "archived";
		message?: RoomMessageInfo;
		seq?: number;
	};
	/** A task lane (`lane:<slug>`) or one of its tasks changed. */
	lane: {
		slug: string;
		action: "created" | "updated" | "task" | "archived";
		taskId?: string;
	};
	/** A cron or heartbeat schedule changed or ran. */
	schedule: {
		id: string;
		action: "created" | "updated" | "paused" | "resumed" | "deleted" | "ran";
		status?: ScheduleRunStatus;
	};
	/** A structured HITL card (choices, visual, secret) was created or resolved. */
	hitl: {
		id: string;
		agentId: string;
		action: "created" | "answered" | "dismissed";
	};
	/** User command guardrails changed. */
	guardrails: {
		action: "updated";
	};
}

export type ServerEventName = keyof ServerEvents;

/** A parsed SSE event: its name as `type`, its payload as `data`. */
export type ServerEvent = {
	[K in ServerEventName]: { type: K; data: ServerEvents[K] };
}[ServerEventName];
