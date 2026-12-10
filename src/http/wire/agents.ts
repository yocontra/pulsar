/**
 * The app's HTTP API (`/api/v1`) on the wire: the one definition of every
 * request, response and SSE payload, shared by the daemon (`views.ts`,
 * `app.ts`, `events.ts`, `transport/http.ts`), the web client and the
 * development mock. Types only: this file and what it imports must stay free
 * of runtime and `node:` imports, so the browser build can compile it.
 */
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

/** What a message would do to an agent: wake it, wait in its inbox, or not arrive. */
export type Wake = "wakes" | "inbox-only" | "held" | "refuses" | "queued";

/** The status the app shows: `needs-you` wins over busy/idle; `unknown` shows as idle. */
export type AgentState = "needs-you" | "busy" | "idle" | "offline" | "unknown";

/** Why an agent waits on the user. */
export interface NeedsYou {
	/**
	 * `approval`: a prompt pulsar relays (answerable in the app); `asked`: the
	 * agent asked the user; `terminal`: the session waits on a dialog in its
	 * own terminal that pulsar does not relay (answer it there).
	 */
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
	/** Same absolute path on one machine. */
	items: ProjectEditOverlap[];
	/** The same repository-relative path in separate linked worktrees. */
	counterparts: ProjectEditOverlap[];
	skipped: number;
	/** Older peers can supply same-file evidence but cannot verify linked worktrees. */
	linkedUnavailable?: string[];
}

export interface SavedSessionHit {
	/** Home machine of a federated result. */
	machine?: string;
	id: string;
	name: string;
	harness: string;
	project: string | null;
	lastSeen: number;
}

/** One agent as the app sees it: tree leaves, lists, previews, the session header. */
export interface AgentRow extends PublicAgent {
	/** Saved local conversation with no live recipient. */
	archived?: boolean;
	/** Live sessions on the same harness in the saved conversation's folder. */
	openSessions?: { id: string; name: string }[];
	machineId: string;
	/** Pool address: `<machineId>/<agent id>`. */
	address: string;
	state: AgentState;
	/** When `state` last changed (ms), for the busy timer. */
	stateSince: number;
	needsYou: NeedsYou | null;
	wake: Wake;
	/** The harness keeps a transcript pulsar can read. */
	hasTranscript: boolean;
	/** Stop (interrupt the current turn) can reach this agent. */
	canStop: boolean;
	/**
	 * The tmux pane it runs in (`%12`), when Pulsar started it there or was
	 * told (`agent.meta.tmux`); absent otherwise and from older daemons.
	 */
	tmux?: string;
	/**
	 * Its subagents, counted: present once Pulsar found at least one (absent
	 * from older daemons and peers, and for agents with none).
	 */
	subagents?: SubagentCounts;
	/** Parent relationship (spawn / fork / handoff), when started from another agent. */
	lineage?: AgentLineage | null;
	/** Hidden from main active lists via soft-archive without stopping. */
	softArchived?: boolean;
}

/** What a subagent is doing: working, waiting between tasks (a teammate), or finished. */
export type SubagentState = "running" | "idle" | "done" | "unknown";

/**
 * How a harness runs it: a `task` (Claude's Task/Agent tool, omp's task), a
 * `teammate` (a Claude Code agent-team member), a `thread` (a Codex spawned
 * thread) or a child `session` (OpenCode).
 */
export type SubagentKind = "task" | "teammate" | "thread" | "session";

/** `AgentRow.subagents`: what the list holds (not those that finished more than a day ago). */
export interface SubagentCounts {
	total: number;
	running: number;
	/** Children waiting on the user, independent of running/idle state. */
	waiting?: number;
	/** Finished ones (absent from older daemons and peers). */
	done?: number;
}

/**
 * Where a message the app sends to a subagent goes: `direct` into the
 * subagent's own session (only where that was verified live), or `parent`:
 * the harness has no way in, so the app offers to send it to the parent
 * agent, naming the subagent. `note` says which, in plain words.
 */
export interface SubagentMessaging {
	mode: "direct" | "parent";
	note: string;
}

/**
 * One subagent of an agent (`GET /agents/:id/subagents`). Subagents are not
 * agents: they are never in `/agents`, the tree's counts, selectors or
 * broadcasts. Only their own id reaches them.
 */
export interface SubagentRow {
	/** Canonical task address from the native Codex thread-spawn record. */
	codexTaskAddress?: string;
	/** Working directory on the home machine. Older peers omit it. */
	cwd?: string | null;
	/** Model explicitly reported for this child session. */
	model?: string;
	/** Conversation subject from the provider, independent of the agent name. */
	conversationTitle?: string;
	/** `<parent id>/sub:<key>`; a remote one carries its parent's pool address. */
	id: string;
	/** The parent agent's id (the same id space as `AgentRow.id`). */
	parentId: string;
	name: string;
	harness: string;
	kind: SubagentKind;
	/**
	 * The color the harness gave it (a Claude teammate's, the same one its
	 * messages carry), null when it gave none: the app then picks one from
	 * the name.
	 */
	color: NoticeColor | null;
	/** The harness's agent type (`Explore`, a Codex role), when it says. */
	agentType: string | null;
	/** What it was asked to do, one line, when the harness says. */
	description: string | null;
	state: SubagentState;
	needsYou?: boolean;
	startedAt: number;
	/** Its log's last write (ms). */
	updatedAt: number;
	finishedAt: number | null;
	/** The parent's tool call that started it (Claude's Task call id). */
	callId: string | null;
	/** Started by another subagent: that one's id. */
	parentSubId: string | null;
	hasTranscript: boolean;
	/** Local stop is available only while the exact child can be cancelled. */
	canStop?: boolean;
	/** The home can read edits recorded in this exact child transcript. */
	/** The parent is a saved session and this child can only be read. */
	archived?: true;
	canReadChanges?: true;
	/** Exact native path the parent uses for an explicitly forwarded message. */
	parentMessagePath?: string;
	/** The running child can accept urgent input during its own turn. */
	canSteer?: boolean;
	/** This child has its own advertised command catalog. */
	canCommands?: boolean;
	controlsRevision?: string;
	/** Verified provider address for explicit forwarding by the parent. */
	parentMessageRecipient?: string;
	/** This home supports exact, path-only attachments through the parent. */
	canForwardAttachments?: true;
	/** Exact saved SDK conversation for an explicit native pi Agent(resume) request. */
	piResumeSessionId?: string;
	messaging: SubagentMessaging;
}

/** `GET /agents/:id/subagents` (also the `subagents` SSE payload's head). */
export interface SubagentList {
	agentId: string;
	items: SubagentRow[];
	total: number;
	running: number;
}

/** What a Stop did: stopped a turn, found none running, or cannot reach it. */
export type InterruptResult =
	| "pending"
	| "interrupted"
	| "not-running"
	| "unsupported";

/** `POST /agents/:id/stop`. */
export interface StopResult {
	agentId: string;
	result: InterruptResult;
	/** How it was attempted, e.g. `codex-app-server`, `extension`, `tmux-escape`. */
	via: string;
	detail?: string;
}

/**
 * How a node reaches a machine: `local` (this one), `tailnet` (a linked
 * pool node), or why a remote machine can't be reached.
 */
export type Link = "local" | "tailnet" | "asleep" | "daemon-down" | "upgrade";

/** Status counts for a group. The buckets sum to `agents`. */
export interface Rollup {
	/** Sessions whose harness has yet to report a turn state. */
	unknown?: number;
	agents: number;
	needsYou: number;
	busy: number;
	idle: number;
	offline: number;
	/** Latest `lastSeen` in the group (ms), null when empty. */
	lastActive: number | null;
}

export type TreeGroup = "machines" | "projects";

/** Tree order: `needs` (attention first), busy first, most recent, or by name. */
export type TreeSort = "needs" | "busy" | "recent" | "name";

export type AgentSort = "attention" | "recent" | "name" | "busy";

export interface TreeNode {
	/** Opaque: pass it back to `/tree/:id/children` and in `expanded`. */
	id: string;
	kind: "machine" | "project" | "agent";
	label: string;
	/** Selector that targets every agent under this node (the scoped composer). */
	selector: string;
	machineId: string | null;
	machine: string | null;
	project: string | null;
	/** Machines: how this node reaches it. */
	link: Link | null;
	/** Machines that can't be reached: "asleep 14m", "daemon down" (federation). */
	reason?: string;
	/** Projects under a machine: how many other machines have it too (federation). */
	elsewhere?: number;
	/** Groups only. */
	rollup: Rollup | null;
	/** Direct children (projects, machines or agents); 0 for an agent. */
	childCount: number;
	/** Agents only. */
	agent: AgentRow | null;
}

export interface Page<T> {
	items: T[];
	total: number;
	nextCursor: string | null;
}

/**
 * `GET /tree`. With `expand`, also the first page of children of the named
 * nodes (`default`: this machine, and every machine when the pool is small,
 * as the app opens them on a device's first visit), so the open branches
 * paint with the top level instead of one round trip later.
 */
export interface TreePage extends Page<TreeNode> {
	expanded?: Record<string, Page<TreeNode>>;
}

/** `GET /agents`. */
export interface AgentsPage extends Page<AgentRow> {
	/** Distinct machines among all matches. */
	machines: number;
	/** Wakeability across all matches. */
	totals: Record<Wake, number>;
}

/** What this daemon serves; the app hides what is missing. */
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
	/** Attachments and the composer's `@` file list. */
	| "attachments"
	/** Start agents from the app (`POST /agents/launch`, src/service/launch.ts). */
	| "launch"
	/** Commit, push and PR from the app (`/agents/:id/git/*`). */
	| "git"
	/** The issue card of an agent's GitHub issue (`/agents/:id/issue`). */
	| "issues"
	/** Message search (`GET /search/messages`); absent with PULSAR_NO_SEARCH. */
	| "search"
	/** Opt-in message search in recent local saved conversations. */
	| "search-saved"
	/** Review an agent's PR: files, threads, comments, reviews (`/agents/:id/git/review`). */
	| "prreview"
	/** `pulsar doctor` for every machine (`GET /diagnostics`). */
	| "diagnostics"
	/** Multi-agent bus rooms (`room:<slug>`), swarm boards, committees, and advisors. */
	| "rooms"
	/** Bus task lanes, durable workflows, and cron/heartbeat schedules (Flight Deck). */
	| "lanes"
	/** Universal HITL payloads (choices, sandboxed visual, secret release). */
	| "hitl"
	/** User command deny/confirm/allow guardrails. */
	| "guardrails";

/** `GET /hello`. */
export interface Hello {
	/** This connection sees only sessions shared by this host. */
	sharedAccess?: boolean;
	version: string;
	machineId: string;
	/** This node's name, e.g. "studio". */
	machine: string;
	fedProtocol: [number, number];
	features: Feature[];
	/**
	 * The caller, when it is the human operator: login, device, and the name
	 * from Tailscale (display name, else login) that tags their messages.
	 */
	you?: { login: string; node: string; name?: string };
	/** The app's URL ("Open on phone"): the pool name later, this node now. */
	appUrl: string;
	/** Reachable workers, including ones with no agents. Older nodes omit this. */
	workers?: string[];
	/** Pool totals. */
	machines: number;
	agents: number;
	/** True until the daemon has seen any agent. */
	firstRun: boolean;
	/**
	 * The passkey session this request carried, or null. User-framed sends,
	 * Stop and removing passkeys need one.
	 */
	session?: UserSessionInfo | null;
	/** This login has a passkey on this node, so a session can be started. */
	canSession?: boolean;
	/**
	 * The browser may keep its session token across reloads: true only when
	 * the calling device runs no pulsar (a phone, a tablet). On a machine with
	 * agents, a token on disk is readable by them; keep it in memory there.
	 */
	persistSession?: boolean;
	/**
	 * The build id of the app this node serves (`<meta name="pulsar-build">`).
	 * An open app running another build reloads into this one. Absent from
	 * older daemons and when no built app is served.
	 */
	webBuild?: string;
}
