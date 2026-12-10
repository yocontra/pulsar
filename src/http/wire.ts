/**
 * The app's HTTP API (`/api/v1`) on the wire: the one definition of every
 * request, response and SSE payload, shared by the daemon (`views.ts`,
 * `app.ts`, `events.ts`, `transport/http.ts`), the web client and the
 * development mock. Types only: this file and what it imports must stay free
 * of runtime and `node:` imports, so the browser build can compile it.
 */
import type {
	NoticeColor,
	TranscriptEvent,
	TranscriptPage as TranscriptPageBase,
} from "../transcripts/types.ts";
import type {
	DeliveredMessage,
	Message,
	Priority,
	PublicAgent,
	Receipt,
	ReceiptState,
} from "../types.ts";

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
} from "../transcripts/types.ts";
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

/**
 * The app's three answers to a permission prompt, and `answer` for any
 * other interaction (the typed answer travels with it).
 */
export type ApprovalDecision =
	| "allow-once"
	| "allow-session"
	| "deny"
	| "answer";

/**
 * Where a prompt stands. `awaiting-provider` holds an app decision until the
 * provider answers. `provider-unconfirmed` means Pulsar has no confirmation
 * that it took effect. `answered-locally` indicates the agent's own prompt
 * closed first. `expired` means the daemon stopped waiting.
 */
export type ApprovalState =
	| "pending"
	| "awaiting-provider"
	| "provider-unconfirmed"
	| "allowed"
	| "denied"
	| "answered-locally"
	| "expired";

/**
 * What a relayed prompt asks of the operator.
 * `permission` is a tool permission prompt (the original approvals);
 * the others carry a typed `prompt` and take a typed `answer`.
 */
export type InteractionKind =
	| "permission"
	| "question"
	| "plan"
	| "confirm"
	| "select"
	| "input";

export interface InteractionOption {
	label: string;
	description?: string;
}

/** One question of a `question` prompt (Claude's AskUserQuestion shape, generalized). */
export interface InteractionQuestion {
	/** The key of its answer (Claude: the question text; omp: the field name). */
	id: string;
	question: string;
	/** A short tag shown as a chip ("Auth method"). */
	header?: string;
	/** More than one option may be picked. */
	multiSelect: boolean;
	/** None: a free-text question. */
	options: InteractionOption[];
	/** Free text ("Other") is accepted besides the options. */
	allowOther: boolean;
	/** Multi-line free text. */
	multiline?: boolean;
	/** Hide what is typed (a password field). */
	secret?: boolean;
}

/** One way to answer a `plan` prompt. */
export interface PlanChoice {
	id: string;
	label: string;
	/** True when this choice lets the agent start (Approve, Execute). */
	approves: boolean;
	/** The choice takes feedback text (Keep planning, Refine). */
	feedback?: boolean;
}

/** The typed payload of a non-permission interaction. */
export type InteractionPrompt =
	| { kind: "question"; title?: string; questions: InteractionQuestion[] }
	| {
			kind: "plan";
			/** The plan, as Markdown (rendered, never as HTML from the agent). */
			plan: string;
			planFile?: string | null;
			choices: PlanChoice[];
	  }
	| { kind: "confirm"; title: string; message: string }
	| {
			kind: "select";
			title: string;
			options: InteractionOption[];
	  }
	| {
			kind: "input";
			title: string;
			placeholder?: string;
			prefill?: string;
			multiline?: boolean;
			secret?: boolean;
	  };

/** The operator's answer to a non-permission interaction. */
export type InteractionAnswer =
	/** Per question id: the picked labels and/or free text (one entry for single-select). */
	| { kind: "question"; answers: Record<string, string[]> }
	| { kind: "plan"; choice: string; feedback?: string }
	| { kind: "confirm"; confirmed: boolean }
	| { kind: "select"; value: string }
	| { kind: "input"; value: string }
	/** Dismissed without an answer (the agent hears "declined"). */
	| { kind: "cancel" };

/** A prompt relayed from a harness (the `approvals` feature): a permission prompt or another interaction. */
export interface Approval {
	requestId: string;
	/** "permission" when absent (nodes before interactions). */
	kind?: InteractionKind;
	/** The typed prompt; absent for a permission prompt. */
	prompt?: InteractionPrompt;
	/** The app's answer, once answered there. */
	answer?: InteractionAnswer;
	/** Shown only: the harness takes the answer on its own screen (Codex). */
	readOnly?: true;
	/** The agent that asks. */
	agentId: string;
	/** The machine it runs on (where "Answered on <machine>" happened). */
	machine: string;
	tool: string;
	/** Exact tool input; the app shows whitespace/control/bidi characters. */
	input: Record<string, unknown>;
	/** sha256 of the canonical tool input (hex); the passkey challenge covers it. */
	inputHash: string;
	cwd: string | null;
	branch: string | null;
	createdAt: number;
	expiresAt: number;
	state: ApprovalState;
	/**
	 * What "Allow for session" adds, as Claude permission rules (for example
	 * `Bash(git init *)` or `directory /repo`); null when the harness offers
	 * nothing narrower than a mode change, so the app offers Allow once only.
	 */
	sessionRules: string[] | null;
	/**
	 * Once decided: "Allowed once by Ada Lovelace · passkey session on Mac
	 * (workstation) · 10:46". The device is the one that proved (its tailnet
	 * node), never the passkey's label.
	 */
	outcome?: string;
	/** Guardrail rule match that forced confirmation or suppressed session grant. */
	guardrail?: GuardrailHit | null;
}

/** `POST /approvals/:id/options` body: the answer the passkey will sign. */
export interface ApprovalOptionsRequest {
	decision: ApprovalDecision;
	/** With `decision: "answer"`: the answer; the challenge covers its hash. */
	answer?: InteractionAnswer;
	/**
	 * Deny only: the note to send with it. The challenge covers its sha256,
	 * and decide must carry the same note, so no relay can change it.
	 */
	note?: string;
}

/**
 * WebAuthn options as JSON (the shapes of `@simplewebauthn/browser`'s
 * `optionsJSON`). Kept loose here so this file needs no WebAuthn types.
 */
export type WebAuthnOptionsJSON = Record<string, unknown> & {
	challenge: string;
};

/**
 * `POST /approvals/:id/options`: sign `options` with the passkey, then
 * decide. `register: true`: the pool has no passkey yet; register this
 * browser's first (`/passkeys/register/*`), then ask again.
 */
export type ApprovalOptions =
	| { options: WebAuthnOptionsJSON }
	| { register: true };

/** `POST /approvals/:id/decide`. */
export interface DecideRequest {
	decision: ApprovalDecision;
	/** With `decision: "answer"`: the same answer the options were for. */
	answer?: InteractionAnswer;
	/** Deny only: told to the agent. */
	note?: string;
	/**
	 * The browser's `startAuthentication` result. Absent for a prompt on this
	 * machine decided with the request's passkey session instead (then
	 * `inputHash`, and for "allow-session" `sessionRules`, are required).
	 */
	assertion?: Record<string, unknown>;
	/** Session decisions: the `inputHash` of the card the operator answered. */
	inputHash?: string;
	/** Session decisions, "allow-session": the rules the card listed. */
	sessionRules?: string[] | null;
}

/** The decision's result. `won: false`: another answer came first; `approval` shows it. */
export interface DecideResponse {
	won: boolean;
	approval: Approval;
}

/**
 * `POST /passkeys/register/options`. Any device of the operator's (a known
 * Tailscale identity) may register a platform passkey with user verification.
 */
export interface PasskeyRegisterOptionsRequest {
	/** "iPhone", "Mac": shown in outcomes and `pulsar passkeys`. */
	label: string;
}

export interface PasskeyRegisterOptions {
	options: WebAuthnOptionsJSON;
}

/** `POST /passkeys/register/verify`. */
export interface PasskeyRegisterVerifyRequest {
	/** The browser's `startRegistration` result. */
	response: Record<string, unknown>;
}

export interface PasskeyInfo {
	id: string;
	label: string;
	createdAt: number;
	lastUsedAt: number | null;
}

/** `GET /passkeys`. */
export interface PasskeyList {
	items: PasskeyInfo[];
}

/** A security-relevant change or a lost answer, shown in every open tab (SSE `security`). */
export interface SecurityNotice {
	kind:
		| "passkey-added"
		| "passkey-removed"
		| "enrollment"
		| "push-subscribed"
		/** `pulsar mesh allow|deny|forget|owner` changed who is in the pool. */
		| "pool-changed"
		/** A node claimed a machine id bound to another node; refused. */
		| "pool-conflict"
		/** A known node answered with a new machine id (reinstalled?); accepted. */
		| "pool-reinstall"
		/**
		 * The app's answer to a relayed prompt (OpenCode) did not reach the
		 * harness: it still waits, and the card is shown again.
		 */
		| "reply-failed"
		/** A user command guardrail rule blocked a tool invocation. */
		| "guardrail";
	/** "New passkey 'iPhone' added on studio". */
	message: string;
	node: string;
	at: number;
}

/** `GET /push/key`: the node's VAPID public key (base64url, uncompressed P-256). */
export interface PushKey {
	publicKey: string;
}

/** `POST /push/subscribe`: the browser's `PushSubscription.toJSON()`. */
export interface PushSubscribeRequest {
	endpoint: string;
	keys: { p256dh: string; auth: string };
}

/** How an agent's turn ended: on its own, or with an error from the harness. */
export type TurnKind = "finished" | "failed";

/**
 * What an ended turn did, read from the end of its log (src/service/turn-summary.ts):
 * the text of its notification. Text is redacted and at most 200 characters.
 */
export interface CatchUpItem {
	id: string;
	at: number;
	name: string;
	machine: string;
	project: string | null;
	text: string;
	files: number;
	event?: string;
	turnId?: string;
	failed?: boolean;
}

export interface TurnSummary {
	/** Stable prompt event for this turn, when it is in the transcript. */
	turnId?: string;
	/** Timestamp of the transcript result, independent of when the node saw it. */
	resultAt?: number;
	/** Transcript event that shows the result. */
	event?: string;
	/** The agent's last message, plain text. */
	text?: string;
	/** When the turn started (the prompt), ms. */
	startedAt?: number;
	/** Files the turn edited or wrote. */
	files?: number;
	/** The harness's error, plain text (failed turns). */
	error?: string;
}

/** Finish and fail notifications on one device: Settings' "Agent activity" select. */
export const TURN_NOTIFY_MODES = [
	"off",
	"errors",
	"notify",
	"sound",
	"both",
] as const;
export type TurnNotifyMode = (typeof TURN_NOTIFY_MODES)[number];

/**
 * `POST /push/settings`: read (no fields) or change this browser's
 * finish/fail settings, kept with its subscription (`endpoint`). Without a
 * subscription only the browser keeps them.
 */
export interface PushSettingsRequest {
	endpoint: string;
	turns?: TurnNotifyMode;
	inApp?: boolean;
	/** Notifications show names and text on the lock screen. */
	previews?: boolean;
	commandApprovals?: boolean;
}

export interface PushSettings {
	/** False when this node holds no subscription for `endpoint`. */
	subscribed: boolean;
	/**
	 * False until this browser sent its choice (a new subscription): no
	 * finish/fail pushes until then. The app sends what this device chose.
	 */
	chosen: boolean;
	turns: TurnNotifyMode;
	inApp: boolean;
	/** Show previews on the lock screen (default on). */
	previews: boolean;
	/** Push notifications for shell permissions (default off). */
	commandApprovals: boolean;
}

/**
 * The text a notification shows, built by the daemon (src/service/push-copy.ts).
 * The payload is encrypted for the browser (RFC 8291), so the push service
 * sees no text. With previews off it is the generic copy, with no names.
 */
export interface PushText {
	title: string;
	body: string;
	/** One notification per tag: a newer one replaces it. */
	tag: string;
	/** The app route a tap opens (`/#/…`). */
	url: string;
}

/**
 * What a push carries: the kind and opaque ids the app understood before
 * (older service workers), and `PushText`. Older daemons send no text: the
 * service worker then shows generic copy.
 */
export type PushPayload = Partial<PushText> &
	(
		| {
				kind: "approval";
				/** The approval's request id (opaque). */
				id: string;
				/** A question, plan or dialog rather than a permission prompt. */
				interaction?: true;
				/** Agents waiting on the user now (the app badge). */
				badge: number;
		  }
		/** A passkey or enrollment change. */
		| { kind: "security"; badge: number }
		/**
		 * An agent the operator recently acted on finished its turn or stopped
		 * with an error. `ref`: an opaque token for that agent on this node
		 * (an agent id can hold a session name); `GET /push/turns/:ref` gives
		 * the agent's id to open.
		 */
		| {
				kind: "finished" | "failed";
				ref: string;
				/** Play the notification's sound ("Notifications with sound"). */
				sound?: true;
		  }
		/** A plan usage limit passed a threshold (`level`, a percent) or was reached. */
		| { kind: "limit"; level: number; reached?: true }
	);

/** `GET /attention` items: who waits on the user, approvals first, newest first. */
export interface AttentionItem {
	/** Stable while the wait lasts: `<address>@<since>`. */
	id: string;
	kind: NeedsYou["reason"];
	agent: AgentRow;
	/** "Approval", or the question. */
	title: string;
	createdAt: number;
	/** The prompt's details; only with the `approvals` feature. */
	approval?: Approval;
	/** Pending structured HITL card (choices, visual, secret) when `kind === "asked"`. */
	hitl?: HitlRequestInfo;
	/**
	 * `terminal` items of this machine's agents: why the prompt is answered
	 * only in the terminal. Absent for agents on other machines.
	 */
	terminal?: TerminalPrompt;
}

/**
 * A prompt only the agent's own terminal can answer, shown read-only.
 * `expired`: the app's time to answer ran out (`approval` is that prompt,
 * no longer answerable); `not-sent`: the prompt never reached the app.
 */
export interface TerminalPrompt {
	why: "expired" | "not-sent";
	/** Exact command targets from the native permission dialog. Read-only. */
	commands?: string[];
	approval?: Approval;
	/** Pending structured HITL card (choices, visual, secret) when `kind === "asked"`. */
	hitl?: HitlRequestInfo;
}

export interface AttentionList {
	/** Recently settled prompts when the caller polls a scoped session view. */
	recentApprovals?: Approval[];
	items: AttentionItem[];
	total: number;
}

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

/**
 * What an agent's worktree has dirty: `worktree` compares the working tree
 * (staged, unstaged and untracked) with HEAD; `base` compares it with the
 * merge base of the default branch (what the branch committed, plus dirty).
 */
export type ChangesMode = "worktree" | "base";

export type ChangeStatus =
	| "modified"
	| "added"
	| "deleted"
	| "renamed"
	| "copied"
	| "typechange"
	| "conflicted"
	| "untracked";

/** One changed file in `GET /agents/:id/changes`. Paths are relative to the repo root. */
export interface ChangedFile {
	path: string;
	/** A rename's or copy's source. */
	oldPath?: string;
	status: ChangeStatus;
	/** Worktree mode: the index has changes for it (`git add`ed). */
	staged: boolean;
	/** Worktree mode: the working tree has changes the index does not. */
	unstaged: boolean;
	binary: boolean;
	/** A symbolic link (its diff shows the link target, never what it points at). */
	symlink?: boolean;
	/** Lines added and removed; null when unknown (binary, too large). */
	added: number | null;
	removed: number | null;
	/** Changes whenever the file's diff may have: a cache key for its diff. */
	key: string;
}

/** A branch compared with another ref: commits on each side. */
export interface BranchCompare {
	ref: string;
	ahead: number;
	behind: number;
}

/** `GET /agents/:id/changes?mode=` (also the `changes` SSE payload). */
export interface ChangesSummary {
	/** Local child ID when showing recorded edits, including reverted edits. */
	recordedChild?: string;
	/** Window of recorded child edits, when reading older history. */
	cursor?: string;
	/** This session has had an observed worktree or branch diff. Older peers omit it. */
	hasChanges?: boolean;
	/** Next older window of recorded edits. Opaque and scoped to this child. */
	nextCursor?: string;
	/** A bounded check could not establish the session's earlier changes. */
	changesHistoryIncomplete?: true;
	agent: string;
	mode: ChangesMode;
	/**
	 * False when there is nothing to diff: `no_cwd` (the agent has no
	 * folder), `not_a_repo`, `git_failed` (git is missing or timed out),
	 * `unsupported` (the agent's machine runs an older pulsar), `no_base`
	 * (base mode, and no default branch was found).
	 */
	available: boolean;
	reason?: "no_cwd" | "not_a_repo" | "git_failed" | "unsupported" | "no_base";
	/** The repo's folder name. */
	repo: string | null;
	/** The worktree's root folder. */
	root: string | null;
	/** Checked-out branch; null when HEAD is detached. */
	branch: string | null;
	/** Short commit id of HEAD; null in a repo with no commits yet. */
	head: string | null;
	upstream: BranchCompare | null;
	/** The default branch the base mode compares with, when known. */
	base: (BranchCompare & { mergeBase: string | null }) | null;
	files: ChangedFile[];
	/** Changed files in all; `files` holds at most 500. */
	total: number;
	truncated: boolean;
	added: number;
	removed: number;
	/** Changes whenever anything above may have. */
	stamp: string;
}

/**
 * `GET /agents/:id/changes/file?mode=&path=`: one file's unified diff (git's
 * own, or one built for an untracked file). `patch` is null for a binary
 * file, one over 512 KB (`tooLarge`), or one that is gone.
 */
export interface FileDiff {
	/** Every recorded child hunk has actual old/new file coordinates. */
	recordedFileLines?: true;
	/** Local child ID when showing recorded edits, including reverted edits. */
	recordedChild?: string;
	/** Window of recorded child edits, when reading older history. */
	cursor?: string;
	path: string;
	oldPath?: string;
	status: ChangeStatus;
	binary: boolean;
	tooLarge: boolean;
	patch: string | null;
	/** The `key` of the summary entry this diff belongs to. */
	key: string;
}

// ------------------------------------------------------------ git actions

/** A pull request of the agent's branch, as `gh` reports it. */
export interface GitPr {
	number: number;
	url: string;
	title: string;
	state: "open" | "draft" | "merged" | "closed";
	base: string;
	head: string;
}

/**
 * `GET /agents/:id/git/status`: what commit, push and PR need, read from
 * the agent's worktree (and `gh` for the PR, cached). `available: false`
 * says why there is nothing to act on.
 */
export interface GitStatus {
	agent: string;
	available: boolean;
	reason?: "no_cwd" | "not_a_repo" | "git_failed" | "unsupported";
	root: string | null;
	/** Checked-out branch; null when HEAD is detached. */
	branch: string | null;
	/** Short commit id of HEAD; null in a repo with no commits. */
	head: string | null;
	/** The repo's default branch (the remote's HEAD, else main / master). */
	defaultBranch: string | null;
	onDefault: boolean;
	/** The remote a push goes to; null when the repo has none. */
	remote: string | null;
	/** The branch's upstream (`origin/feat`); null before the first push. */
	upstream: string | null;
	/**
	 * Where a push goes: the same-named branch on the push remote
	 * (`origin/feat`), whatever the upstream is. Null without a branch or
	 * a remote.
	 */
	pushTo: string | null;
	/** The upstream is set but its branch is gone (deleted after a merge). */
	upstreamGone: boolean;
	/**
	 * Commits on the branch / on `pushTo` only, when the upstream is
	 * `pushTo`; 0 otherwise (no upstream, another branch, gone).
	 */
	ahead: number;
	behind: number;
	/** Changed files (staged, unstaged, untracked). */
	dirty: number;
	/** Files with merge conflicts. */
	conflicted: number;
	/** A merge, rebase, cherry-pick or revert in progress. */
	operation: "merge" | "rebase" | "cherry-pick" | "revert" | null;
	/** The push remote is on GitHub (PRs through `gh`). */
	github: boolean;
	/** `gh` on the agent's machine; null when not asked (no GitHub remote). */
	gh: "ok" | "missing" | "logged_out" | "error" | null;
	/** The branch's PR, open or not; null when none (or `gh` can't tell). */
	pr: GitPr | null;
}

/** One CI check of a PR. */
export interface GitCheck {
	name: string;
	state: "pass" | "fail" | "pending" | "skipped";
	url: string | null;
	workflow: string | null;
}

/** A review or a review comment on a PR (text from GitHub: untrusted). */
export interface GitReviewComment {
	author: string;
	body: string;
	/** An inline comment's file and line; null for a review's summary. */
	path: string | null;
	line: number | null;
	/** A review's verdict, for a review's summary. */
	verdict?: "approved" | "changes_requested" | "commented";
	url: string | null;
	at: string | null;
}

/** `GET /agents/:id/git/pr`: the branch's PR with checks and review comments. */
export interface GitPrDetails {
	agent: string;
	pr: GitPr | null;
	/** Why there is no PR to show: no GitHub remote, gh missing or logged out. */
	reason?: "no_github" | "gh_missing" | "gh_logged_out" | "gh_error";
	message?: string;
	checks: GitCheck[];
	review: "approved" | "changes_requested" | "review_required" | null;
	comments: GitReviewComment[];
}

/** Supported issue tracker / forge backends. */
export type ForgeProvider = "github" | "gitlab" | "linear" | "jira";

/** Where pulsar found the issue an agent works on. */
export type IssueSource = "tag" | "branch" | "pr" | "message";

/** One GitHub, GitLab, Linear, or Jira issue, as the issue card shows it (bounded; body is Markdown). */
export interface IssueInfo {
	provider?: ForgeProvider;
	/** Native key (`#1378`, `!42`, or `ENG-123`). */
	key?: string;
	number: number;
	title: string;
	state: "open" | "closed";
	stateReason: "completed" | "not_planned" | null;
	/** The issue's page (https only). */
	url: string | null;
	/** Label names with their hex color (no `#`), when provided. */
	labels: { name: string; color: string | null }[];
	assignees: string[];
	author: string | null;
	/** The body's first part (Markdown); `truncated` when cut. */
	body: string;
	truncated: boolean;
	updatedAt: string | null;
}

/**
 * `GET /agents/:id/issue`: the issue the agent works on (its `issue:` tag),
 * read on the agent's machine. Always 200: `reason` says why there
 * is no card.
 */
export interface IssueDetails {
	agent: string;
	provider?: ForgeProvider;
	/** Alphanumeric key when tracking Linear or Jira (`ENG-123`). */
	key?: string;
	/** The issue number the agent's tags name; null when none or non-numeric. */
	number: number | null;
	/** How it was found (absent for an older home node). */
	source?: IssueSource;
	issue: IssueInfo | null;
	reason?:
		| "no_issue"
		| "no_github"
		| "gh_missing"
		| "gh_logged_out"
		| "not_found"
		| "gh_error"
		| "unsupported";
	message?: string;
}

/**
 * `POST /agents/:id/git/commit`. Every field but `assertion` is the acting
 * op's params (a remote proof covers exactly them). `confirmBusy` and
 * `confirmDefault` say the operator confirmed a commit while the agent
 * works, or on the default branch.
 */
export interface GitCommitParams {
	/** Paths from the changes summary (a rename: both paths). */
	files: string[];
	message: string;
	/** Commit on this new branch (switched to first). */
	newBranch?: string;
	confirmBusy?: boolean;
	confirmDefault?: boolean;
}
export interface GitCommitResult {
	sha: string;
	branch: string | null;
	subject: string;
	files: number;
}

/** `POST /agents/:id/git/push`. */
export interface GitPushParams {
	confirmBusy?: boolean;
	confirmDefault?: boolean;
}
export interface GitPushResult {
	branch: string;
	remote: string;
	upstream: string;
	/** False: the upstream already had every commit. */
	pushed: boolean;
}

/** `POST /agents/:id/git/pr`: title and body default to the commits'. */
export interface GitPrParams {
	title?: string;
	body?: string;
	draft?: boolean;
}
export interface GitPrResult {
	pr: GitPr;
	/** False: the branch already had this PR. */
	created: boolean;
}

/** `POST /agents/:id/git/merge`: merge a PR/MR or local branch and optionally clean up linked worktree. */
export interface GitMergeParams {
	method?: "merge" | "squash" | "rebase";
	deleteBranch?: boolean;
	removeWorktree?: boolean;
	confirmBusy?: boolean;
}

export interface GitMergeResult {
	ok: true;
	method: "merge" | "squash" | "rebase";
	via: "gh" | "glab" | "local";
	branch: string | null;
	target: string | null;
	prNumber?: number | null;
	branchDeleted: boolean;
	worktreeRemoved: boolean;
	message: string;
}

/** `POST /agents/:id/git/suggest`: suggest commit or PR title/body from changes. */
export interface GitSuggestParams {
	kind: "commit" | "pr";
	files?: string[];
}

export interface GitSuggestResult {
	source: "llm" | "heuristic";
	model?: string;
	message?: string;
	title?: string;
	body?: string;
}

export interface LlmConfigStatus {
	configured: boolean;
	baseUrl: string;
	model: string;
	source: "env" | "file" | "none";
}

export interface ForgesStatus {
	gh: { installed: boolean; loggedIn: boolean };
	glab: { installed: boolean; loggedIn: boolean };
	linear: { configured: boolean; source: "env" | "file" | "none" };
	jira: {
		configured: boolean;
		baseUrl: string | null;
		email?: string | null;
		source: "env" | "file" | "none";
	};
}

export interface IntegrationsStatus {
	llm: LlmConfigStatus;
	forges: ForgesStatus;
}

export interface ForgeIssueItem {
	id: string;
	provider: ForgeProvider;
	key: string;
	number?: number;
	title: string;
	state: "open" | "closed";
	url: string | null;
	labels: string[];
	branchSuggestion: string;
	project?: string;
	body?: string;
}

/** One file of a PR's diff, as GitHub has it at the PR's head. */
export interface GitReviewFile {
	path: string;
	/** A rename's old path. */
	oldPath: string | null;
	status: "added" | "removed" | "modified" | "renamed";
	added: number;
	removed: number;
	/** GitHub sent no patch: a binary file, or one too large to show. */
	binary: boolean;
	tooLarge: boolean;
}

/** One comment of a review thread (text from GitHub: untrusted). */
export interface GitThreadComment {
	id: number;
	author: string;
	body: string;
	at: string | null;
	url: string | null;
}

/** A review thread on a line of the PR's diff. */
export interface GitReviewThread {
	/** GitHub's node id (resolve, reply). */
	id: string;
	path: string;
	/** The line on its side at the PR's head; null when outdated. */
	line: number | null;
	startLine: number | null;
	originalLine: number | null;
	/** LEFT: the old side (a removed line); RIGHT: the new side. */
	side: "LEFT" | "RIGHT";
	outdated: boolean;
	resolved: boolean;
	canResolve: boolean;
	canReply: boolean;
	comments: GitThreadComment[];
	/** Comments past the first 100, not read (see them on GitHub). */
	moreComments?: number;
}

/**
 * `GET /agents/:id/git/review`: the branch's PR for review: its
 * description, files, threads, checks and reviews. Patches come per file
 * (`GET /agents/:id/git/review/file`).
 */
export interface GitPrReview {
	agent: string;
	pr: GitPr | null;
	reason?: GitPrDetails["reason"];
	message?: string;
	/** The PR's head commit (a line comment names it). */
	head: string | null;
	body: string;
	author: string | null;
	/** The gh account on the agent's machine wrote the PR (no approve). */
	ownPr: boolean;
	checks: GitCheck[];
	review: GitPrDetails["review"];
	/** Submitted reviews with a summary or a verdict. */
	reviews: GitReviewComment[];
	files: GitReviewFile[];
	/** More files changed than are listed. */
	truncated: boolean;
	threads: GitReviewThread[];
	/**
	 * Some threads or comments were not read (or reading them failed): the
	 * open count is a lower bound. The app says so and links to GitHub.
	 */
	threadsTruncated: boolean;
}

/** `GET /agents/:id/git/review/file?path=`: one file's patch (hunks only). */
export interface GitReviewPatch {
	agent: string;
	path: string;
	patch: string | null;
	binary: boolean;
	tooLarge: boolean;
}

/** `POST /agents/:id/git/comment`: a new comment on a line of the PR. */
export interface GitCommentParams {
	/** The PR and head commit the operator saw; refused if they moved. */
	number: number;
	head: string;
	path: string;
	line: number;
	side: "LEFT" | "RIGHT";
	body: string;
}

/** `POST /agents/:id/git/reply`: a reply in a review thread. */
export interface GitReplyParams {
	number: number;
	thread: string;
	body: string;
}

/** `POST /agents/:id/git/resolve`: resolve or reopen a review thread. */
export interface GitResolveParams {
	number: number;
	thread: string;
	resolved: boolean;
}

/** `POST /agents/:id/git/review`: submit a review. */
export interface GitReviewParams {
	number: number;
	/** The commit shown when the operator opened the review form. */
	head: string;
	event: "comment" | "approve" | "request_changes";
	body: string;
}

/** What a question is about (socket `lookup`), as the parser read it. */
export interface AskIntent {
	paths: string[];
	/** PR / issue numbers. */
	numbers: string[];
	branches: string[];
	projects: string[];
	machines: string[];
	/** Agent names (lowercase). */
	agents: string[];
	state: "idle" | "busy" | null;
	/** Other words, matched against branches, activity, tags and paths. */
	words: string[];
}

/** One agent that fits a question, and why. */
export interface AskMatch {
	agent: AgentRow;
	score: number;
	/** "Edited src/auth/session.ts 4m ago", "PR #1402", "branch fix-1378". */
	evidence: string[];
}

/** Socket `lookup {question, selector?}` (`pulsar ask`, MCP `list_agents question`): answered from what pulsar knows; nobody is woken. */
export interface AskRequest {
	question: string;
	selector?: string;
}

export interface AskResponse {
	question: string;
	intent: AskIntent;
	matches: AskMatch[];
	/** Matches before the cut. */
	total: number;
	/** Agents considered. */
	scanned: number;
	/** Some pool machines did not answer in time (`missing` names them). */
	partial?: boolean;
	missing?: string[];
}

/**
 * A passkey session: proof (Face ID / Touch ID) that the user is at this
 * browser, for actions an agent on the same machine must not take as them.
 */
export interface UserSessionInfo {
	id: string;
	/** The browser's device ("Mac", "iPhone"), as it named itself when the session began. */
	device: string;
	/** The tailnet node the browser runs on. */
	node: string;
	createdAt: number;
	expiresAt: number;
	lastUsedAt: number;
}

/** `POST /session/options {device}`: WebAuthn request options to sign. */
export interface SessionOptionsResponse {
	requestId: string;
	options: unknown;
}

/** `POST /session/verify {requestId, assertion}`. Send the token as `Authorization: Bearer`. */
export interface SessionVerifyResponse {
	token: string;
	session: UserSessionInfo;
}

/** `POST /passkeys/register/verify`: the new passkey, and a session (registering proves presence). */
export interface PasskeyRegisterResponse extends PasskeyInfo {
	token: string;
	session: UserSessionInfo;
}

/** `PUT /subscriptions/:streamId` replaces the stream's whole set. */
export interface Subscription {
	/** Expanded tree node ids: their children stay live. */
	expanded: string[];
	/** The visible tree: its top-level nodes' rollups stay live. */
	window: { group: TreeGroup; filter?: string } | null;
	/** The open agent: its row and its live transcript. */
	session: string | null;
	/** The broadcast builder's selector: match count, machines, wake totals. */
	query: string | null;
	/** A page of agents kept live (the builder's preview, a list view). */
	results: {
		selector: string;
		sort?: AgentSort;
		offset?: number;
		limit?: number;
	} | null;
	/** Message ids whose receipts are on screen. */
	receipts: string[];
	/** The open changes viewer: that agent's worktree changes stay live. */
	changes?: { agent: string; mode: ChangesMode } | null;
	/**
	 * Agents whose subagent lists are on screen (an expanded sidebar row, an
	 * agent page): `subagents` events keep them live. Absent: none.
	 */
	subagents?: string[];
	/** Agents whose queue strip is on screen: `queue` events keep it live. Absent: none. */
	queue?: string[];
	/**
	 * Agents whose git status is on screen (a session header): `git` events
	 * say when their worktree, HEAD or upstream moved. Absent: none.
	 */
	git?: string[];
}

/** Error bodies: `{error: {code, message}}`, plus a fresh dry run on a `/send` 409. */
export interface ApiErrorBody {
	error: { code: string; message: string };
}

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

/** `GET /usage` periods. */
export type UsagePeriod = "24h" | "7d" | "30d" | "90d";

/** Token counts; `input` is uncached input only. */
export type ContextTierTokens = Pick<
	UsageTokens,
	"input" | "output" | "cacheRead" | "cacheWrite5m" | "cacheWrite1h"
>;

export interface UsageTokens {
	/** Subset already included in the totals, eligible for a long-context rate. */
	longContext?: ContextTierTokens;
	input: number;
	/** Input tokens whose cache split was incomplete. */
	inputUnspecified?: number;
	cacheRead: number;
	cacheWrite5m: number;
	cacheWrite1h: number;
	/** Cache writes whose lifetime the provider did not report. */
	cacheWriteUnspecified?: number;
	output: number;
	/** Model responses or ACP prompt totals counted, depending on the source. */
	records: number;
}

export type UsageTokenSource = "reported" | "local" | "unavailable";
export type UsageCostSource =
	| "reported"
	| "estimated"
	| "local"
	| "unavailable";

/** Tokens for one machine, harness and model in one hour (24h) or local day. */
export interface UsageRow extends UsageTokens {
	machine: string;
	harness: string;
	model: string;
	/** Bucket start (ms). */
	t: number;
	/** API estimate in US dollars; null when the model has no price. */
	cost: number | null;
	tokenSource?: UsageTokenSource;
	costSource?: UsageCostSource;
}

/** A model price in US dollars per million tokens. */
export interface UsagePrice {
	model: string;
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite5m: number;
	cacheWrite1h: number;
	source: "default" | "custom";
}

/** `GET /usage`: the pool's token usage, priced by this node. */
export interface UsageReport {
	period: UsagePeriod;
	from: number;
	to: number;
	bucket: "hour" | "day";
	rows: UsageRow[];
	/** Sessions with usage in the period, per machine and harness. */
	sessions: { machine: string; harness: string; count: number }[];
	/** Every machine asked; `error` when it did not answer. */
	machines: { id: string; name: string; error: string | null }[];
	prices: UsagePrice[];
	/** This node's last finished scan of session files (ms), null before the first. */
	scannedAt: number | null;
	scanning: boolean;
	/** Plan usage limits each machine's harnesses last reported (current windows only). */
	limits?: (LimitState & { machine: string })[];
	/** When the operator is warned about limits (this node's setting). */
	limitSettings?: LimitSettings;
}

/** `GET /agents/:id/usage`: one agent's session so far. */
export interface AgentUsage {
	/** Retained usage buckets of this conversation, including its indexed subagents. */
	period?: { firstHour: number; lastHour: number };
	/** The model breakdown, with costs when they can be attributed. */
	byModel?: {
		model: string;
		cost: number | null;
		records: number;
		totalTokens?: number;
	}[];
	agent: string;
	tokens: UsageTokens;
	cost: number | null;
	/** The provider supplied a cumulative estimate instead of Pulsar pricing these tokens. */
	providerEstimate?: true;
	/** Cost of priced models when at least one other model is unpriced. */
	pricedSubtotal?: number;
	tokenSources?: UsageTokenSource[];
	costSources?: UsageCostSource[];
	/** Tokens in the latest request; `window` when the harness reports it. */
	context: { used: number; window: number | null } | null;
	model: string | null;
	/** Its harness's plan limits on its machine (current windows only). */
	limits?: LimitState[];
}

/**
 * One plan usage limit as a harness last reported it (src/usage/limits.ts).
 * Codex reports a percentage; Claude Code, pi and omp only say when the
 * limit is reached (`usedPercent` 100, `reached`).
 */
export interface LimitState {
	harness: string;
	/** The harness's limit or provider id ("" when it names none). */
	account: string;
	/** A stable id for the window ("m10080", "seven_day", "weekly"). */
	window: string;
	/** "Weekly", "5-hour". */
	label: string;
	usedPercent: number | null;
	reached: boolean;
	/** The provider's cached quota reading, distinct from a rejected request. */
	cached?: true;
	/** When the window resets (ms), when known. */
	resetsAt: number | null;
	/** When the harness reported it (ms). */
	at: number;
	plan: string | null;
}

/** `GET`/`PUT /usage/limits`: every machine's current limits (last readings) and the settings. */
export interface UsageLimits {
	limits: (LimitState & { machine: string })[];
	settings: LimitSettings;
}

/** `PUT /usage/limits`: warn at these percents and when a limit is reached. */
export interface LimitSettings {
	enabled: boolean;
	/** 1 to 3 whole percents, ascending (default 80 and 95). */
	thresholds: number[];
}

/** A limit passed a threshold or was reached (SSE `limit`; Web Push has no names). */
export interface LimitWarning {
	harness: string;
	label: string;
	/** The threshold passed, or 100 when reached. */
	level: number;
	reached: boolean;
	usedPercent: number | null;
	resetsAt: number | null;
}

// ------------------------------------------------------------ attachments

/** One file the operator attaches, as the browser describes it before upload. */
export interface AttachmentFileSpec {
	name: string;
	/** The browser's media type ("" when unknown). */
	type: string;
	size: number;
	/** Hex SHA-256 of the file's bytes. */
	sha256: string;
}

/**
 * `POST /agents/:id/attachments` params, signed as one `attachments.upload`
 * act: every file of one message, so one proof covers the whole upload.
 */
export interface AttachmentManifest {
	/** Bind this parent upload to one exact local child for explicit forwarding. */
	forwardTo?: string;
	/** Random per upload: two uploads of the same files are two acts. */
	nonce: string;
	files: AttachmentFileSpec[];
}

/** The upload the home node opened: then `PUT …/attachments/:upload/:index` per file. */
export interface AttachmentUpload {
	upload: string;
	/** The home can report saved offsets and accept the remaining bytes. */
	resumable?: true;
	/** Until then the upload takes bytes (ms since epoch). */
	expiresAt: number;
	files: { index: number; name: string }[];
}

/** A file saved on the agent's machine. */
export interface AttachmentSaved {
	/** Opaque receipt for a path-only upload bound to a specific child. */
	forwardRef?: string;
	/** Available image delivery method when this upload completed. Older peers omit it. */
	imageDelivery?: "inline" | "path";
	/** Opaque reference for a verified uploaded image. */
	imageRef?: string;
	name: string;
	/** Sniffed for images; else the browser's type. */
	type: string;
	size: number;
	/** Absolute path on the agent's machine. */
	path: string;
}

/** The home machine's confirmation of bytes written for this file. */
export interface AttachmentProgress {
	received: number;
	file: AttachmentSaved | null;
}

/** The answer to one `PUT …/attachments/:upload/:index`. */
export interface AttachmentPut {
	received: number;
	file: AttachmentSaved;
}

/** One `@` menu row: a tracked or untracked file, or a folder, relative to the agent's folder. */
export interface FileHit {
	path: string;
	kind: "file" | "dir";
}

/** `GET /agents/:id/files?q=`. */
export interface FileSearch {
	agent: string;
	available: boolean;
	/** Why there is no list (`no_cwd`, `workspace_missing`, `not_git`, `unavailable`, `unsupported`). */
	reason?: string;
	items: FileHit[];
	/** The folder holds more files than are searched. */
	truncated?: boolean;
}

/** One row of the file viewer's folder listing. */
export interface FileEntry {
	/** The file or folder name. */
	name: string;
	/** Relative to the agent's folder. */
	path: string;
	kind: "file" | "dir";
}

/**
 * `GET /agents/:id/files/tree?path=`: one folder of the agent's folder
 * (`path` empty: its top). Files git ignores are left out, unless the
 * folder itself is ignored or not in a repo (then it is read as it is).
 */
export interface FileTree {
	agent: string;
	path: string;
	available: boolean;
	/** `no_cwd`, `workspace_missing`, `not_found` (no such folder in it), `unavailable`, `unsupported`. */
	reason?: string;
	entries: FileEntry[];
	/** More entries than are listed. */
	truncated?: boolean;
}

/**
 * `GET /agents/:id/files/content?path=`: one file of the agent's folder.
 * `text` up to 1 MB (`truncated` past it); an image's bytes come from the
 * same route with `raw=1`. A secret-looking file (`.env`, keys) is
 * `sensitive` until asked with `reveal=1`.
 */
export interface FileContent {
	agent: string;
	path: string;
	available: boolean;
	/** `no_cwd`, `workspace_missing`, `not_found`, `not_file`, `refused` (in `.git`), `unavailable`, `unsupported`. */
	reason?: string;
	/** `sensitive`: the name looks like a secret; ask again with `reveal=1` to show it. */
	kind?: "text" | "image" | "pdf" | "binary" | "too_large" | "sensitive";
	/** Bytes on disk. */
	size?: number;
	text?: string;
	/** SHA-256 hex digest of the file's UTF-8 bytes when read untruncated. */
	hash?: string;
	truncated?: boolean;
	/** An image's type: png, jpeg, gif or webp. */
	mediaType?: string;
	/** The path from the git worktree's top (what Changes lists); null outside a repo. */
	repoPath?: string | null;
}

/** `POST /agents/:id/files/write` body (besides `assertion`). */
export interface FileWriteParams {
	path: string;
	content: string;
	/** SHA-256 hex digest from `GET /files/content` to detect concurrent edits. */
	expectedHash?: string;
	/** Overwrite even if `expectedHash` no longer matches disk. */
	force?: boolean;
}

export interface FileWriteResult {
	path: string;
	size: number;
	hash: string;
	savedAt: number;
}

// ------------------------------------------------------------------ launch

/** Harnesses the app can start (src/service/launch.ts has their fixed commands). */
export type LaunchHarness = import("../harnesses/catalog.ts").Launchable["id"];

/**
 * `POST /agents/launch` params, signed as they are (the acting challenge
 * covers a digest of exactly this object). `nonce`: the client's id for one
 * press of Send, so a repeat starts nothing new.
 */
export interface LaunchSettings {
	model?: string;
	effort?: string;
}

export interface LaunchParams extends LaunchSettings {
	shared?: boolean;
	nonce: string;
	/** An absolute folder on that machine (`~/` is its home). */
	cwd: string;
	harness: LaunchHarness;
	/** Explicitly use this harness's native local terminal. */
	native?: true;
	/** `worktree`: a new git worktree next to the repo, on a new branch. */
	workspace: "current" | "worktree";
	/** The new branch (worktree only); Pulsar names one when absent. */
	branch?: string;
	/** What the new branch starts from (worktree only); HEAD when absent. */
	base?: string;
	/** Reopen this exact archived session in its original workspace. */
	resumeSessionId?: string;
	/** The first message, sent once the agent is ready. */
	prompt?: string;
	/** The agent's name in Pulsar. */
	name?: string;
	/** Initial tags applied to the launched agent. */
	tags?: string[];
	/** Saved AgentProfile id or name whose defaults populate unset launch fields. */
	profile?: string;
	/** Copy detected `.env*` files into new worktrees (default true). */
	copyEnv?: boolean;
	/** Agent id that launched, forked, or handed off to this session. */
	parentAgentId?: string;
	/** Relationship between `parentAgentId` and the new agent. */
	lineageKind?: "spawn" | "fork" | "handoff";
	/** Optional checkpoint id or ref whose workspace tree seeds a forked worktree. */
	checkpointRef?: string;
}

/** `POST /agents/launch` body. */
export interface LaunchRequest {
	/** Another machine (id or name); absent: this one. */
	machine?: string;
	params: LaunchParams;
	/** On another machine: the passkey assertion over its challenge. */
	assertion?: unknown;
}

export type LaunchStep =
	| "worktree"
	| "starting"
	| "waiting"
	/** A dialog in the agent's own terminal (folder trust): answer it there. */
	| "terminal"
	| "sending"
	| "done"
	| "failed";

/** One launch, as `POST /agents/launch`, `GET /launches/:id` and the `launch` event show it. */
export interface LaunchState {
	/** On another machine: `<machineId>/<id>`. */
	id: string;
	machineId: string;
	machine: string;
	harness: LaunchHarness;
	/** The folder the agent runs in (the new worktree's, when one was made). */
	cwd: string;
	branch: string | null;
	step: LaunchStep;
	/** A previously running launch interrupted by its home daemon restarting. */
	uncertain?: true;
	/** The relay has lost contact with the home daemon. */
	reconnecting?: true;
	/** The managed integration requires sign-in and the native executable was verified. */
	nativeFallback?: true;
	/** The terminal's dialog, or how far a step got. */
	detail: string | null;
	/** Why it failed (`step: "failed"`). */
	error: string | null;
	/** The agent once it showed up (a pool address on another machine). */
	agentId: string | null;
	/** It runs in this tmux session (`tmux attach -t <session>` on that machine). */
	session: string | null;
	/** A first message was given, and whether it went out. */
	prompt: boolean;
	sent: boolean;
	startedAt: number;
	updatedAt: number;
}

/** One folder agents ran in on a machine (`GET /machines/:m/projects`). */
export interface LaunchProject {
	path: string;
	name: string;
	/** Live agents there now. */
	agents: number;
	lastSeen: number;
}

/** `GET /machines/:m/projects`: where and what that machine can start. */
export interface LaunchOptions {
	machineId: string;
	machine: string;
	/** Its home folder (`~`). */
	home: string;
	projects: LaunchProject[];
	harnesses: {
		id: LaunchHarness;
		label: string;
		installed: boolean;
		/** Preferred launch path found on this machine; older peers omit it. */
		mode?: "acp" | "native";
		/** This node can verify explicit settings before a managed agent starts its first turn. */
		settings?: Partial<
			Record<keyof LaunchSettings, { value: string; label: string }[]>
		>;
	}[];
	/**
	 * False while the login shell is still looking (a slow rc file): then
	 * `installed` means nothing yet. Absent from older daemons.
	 */
	checked?: boolean;
	/** Auto-detected `.env*` filenames for the requested folder, when probed. */
	envFiles?: string[];
}

/** `GET /machines/:m/refs?cwd=`: branches to start a worktree from. */
export interface LaunchRefs {
	/** The repo's top folder; null when `cwd` is not in a git repo. */
	root: string | null;
	/** The checked-out branch (null: detached or no repo). */
	current: string | null;
	branches: { name: string; remote: boolean }[];
}

/** A doctor row: passed, worth knowing, or a problem. */
export type DiagLevel = "ok" | "note" | "bad";

/** One `pulsar doctor` check, as the CLI prints it and the app shows it. */
export interface DiagCheck {
	/** Where it belongs: "daemon", "harnesses", "approvals", "remote access", "mesh", "devices". */
	group: string;
	level: DiagLevel;
	text: string;
	/** What to do about it, when there is something to do. */
	fix: string | null;
}

/** A harness doctor found on the machine. */
export interface DiagHarness {
	id: string;
	label: string;
	/** Its `--version`, when it answered. */
	version: string | null;
	configured: boolean;
}

/** What doctor read about a machine, besides the checks. */
export interface DiagFacts {
	/** Tailscale: "running", "stopped", "logged-out", "needs-approval", "not-running", "missing". */
	tailscale: {
		state: string;
		version: string | null;
		dnsName: string | null;
		magicDns: boolean | null;
	} | null;
	/** Days until the node certificate expires (negative: expired). */
	certDays: number | null;
	harnesses: DiagHarness[];
}

/** One machine's doctor report, made by its own daemon. */
export interface LocalDiagnostics {
	version: string;
	platform: string;
	/** Daemon uptime in seconds. */
	uptimeS: number;
	agents: number;
	/** Event-loop delay since the daemon started (ms). */
	eventLoop: { p99: number; max: number; stalls: number } | null;
	checks: DiagCheck[];
	facts: DiagFacts;
	/** When the checks ran (ms). */
	checkedAt: number;
}

/** `GET /diagnostics`: a machine in the pool. */
export interface MachineDiagnostics {
	machineId: string;
	name: string;
	/** The machine serving this answer. */
	self: boolean;
	/** Its Pulsar version, from its report or its last hello. */
	version: string | null;
	report: LocalDiagnostics | null;
	/** Why there is no report (offline, too old, failed). */
	error: string | null;
	/** "upgrade pulsar on studio": it runs an older version than the newest in the pool. */
	upgrade: string | null;
	/**
	 * In `GET /diagnostics`: its report is still to come; ask for it with
	 * `GET /diagnostics/:machineId`. False once answered (or unreachable).
	 */
	pending: boolean;
}

/**
 * `GET /diagnostics`: every machine in the pool, at once, with no reports
 * yet (`pending`), or why one can't be asked; `newest` from their hellos.
 */
export interface DiagnosticsReport {
	machines: MachineDiagnostics[];
	/** The newest Pulsar version in the pool. */
	newest: string | null;
}

/**
 * Why a queued message has not reached the agent's conversation yet:
 * `steering` waits for the next model call, `idle` waits for the turn to end, `next-turn`
 * waits in the inbox, `held` the agent holds its messages, `retrying` a
 * push failed or a redelivery waits, `offline` the agent's machine can't be
 * reached, `sending` it is on its way to that machine.
 */
export type QueueState =
	| "steering"
	| "idle"
	| "next-turn"
	| "held"
	| "retrying"
	| "offline"
	| "sending";

/** One message in an agent's queue (`GET /agents/:id/queue`). */
export interface QueueItem {
	messageId: string;
	/** The recipient as the app names it (a pool address on another machine). */
	agentId: string;
	from: { id: string; name: string };
	/** The operator sent it from the app (on any of their machines). */
	mine: boolean;
	body: string;
	priority: Priority;
	createdAt: number;
	state: QueueState;
	detail: string | null;
	attempt: number;
	/** The next try (retrying), or null. */
	dueAt: number | null;
	/** `home`: on the agent's machine. `outbox`: on this node, waiting for that machine. */
	where: "home" | "outbox";
	canWithdraw: boolean;
	canPromote: boolean;
	canEdit: boolean;
	/** Why an action is not offered, for its tooltip. */
	why: { withdraw?: string; promote?: string; edit?: string };
}

/** `GET /agents/:id/queue` (also the `queue` SSE payload). */
export interface QueueList {
	agentId: string;
	items: QueueItem[];
	/** Set when the agent's machine did not answer: only this node's part is listed. */
	partial?: string | null;
}

/** What a queue action did. */
export interface QueueActResult {
	ok: true;
	/** The recipient's receipt afterwards. */
	receipt: Receipt | null;
}

/**
 * Agent modes (src/service/controls.ts): Claude Code's permission modes, or
 * plan vs regular for the other harnesses. Ids are the harness's own
 * (`default`, `acceptEdits`, `plan`, `auto`, `bypassPermissions`; `build`
 * for OpenCode).
 */
export interface ModeOption {
	id: string;
	label: string;
	/** One line on what the mode does. */
	hint?: string;
}

/** `GET /agents/:id/modes`. */
export interface AgentModes {
	agentId: string;
	/** A completed Codex plan that can start an implementation turn in this thread. */
	codexPlan?: { id: string; text: string };
	/** The modes this harness has; empty when it has none. */
	modes: ModeOption[];
	/** The mode now, or the last one seen (`live: false`); null when unknown. */
	current: string | null;
	/** Read from the agent's own screen or API now; false: the last mode its log recorded. */
	live: boolean;
	/** Pulsar can switch this agent's mode now. */
	canSwitch: boolean;
	/** Why it can't (`canSwitch: false`), in words for the operator. */
	reason?: string;
	/** A caveat about switching, e.g. that the terminal may not show the change. */
	note?: string;
}

/** What happened to a mode switch or a command (`POST /agents/:id/mode`, `/command`). */
export type ControlOutcome =
	/** Done (a mode switch was read back from the agent). */
	| "ok"
	/** This agent has no way to do it from outside (not in tmux, no API). */
	| "unsupported"
	/** Not now: the agent runs a turn, or someone has unsent text in its terminal. */
	| "busy"
	/** The terminal shows something Pulsar does not recognise (a dialog, a menu). */
	| "blocked"
	/** Tried and failed; `detail` says why. */
	| "failed";

export interface ControlResult {
	agentId: string;
	result: ControlOutcome;
	/** How: `tmux`, `codex-app-server`, `opencode-api`, `extension`. */
	via: string;
	detail?: string;
	/** After a mode switch: the mode the agent shows now. */
	mode?: string | null;
}

/** Where a `/` menu entry comes from. */
export type CommandSource = "builtin" | "project" | "user" | "plugin" | "agent";

/** One entry of the composer's `/` menu. */
export interface CommandEntry {
	/** Only the native terminal can execute this entry. */
	terminalOnly?: boolean;
	/** Typed after the `/`, e.g. `compact`, `review-pr`, `gh:review`. */
	name: string;
	description: string;
	source: CommandSource;
	/** A skill (model instructions) rather than a command. */
	skill?: boolean;
	/** What goes after the name, e.g. `<pr number>`. */
	args?: string;
	/** Advertised values for a single command argument. */
	argumentChoices?: { value: string; label: string }[];
	/** The provider-confirmed choice before editing the command draft. */
	currentArgument?: string;
	/**
	 * Run with no arguments it opens a picker or dialog in the terminal,
	 * which only someone at the terminal can answer.
	 */
	dialog?: boolean;
	/** The plugin it belongs to (`source: "plugin"`). */
	plugin?: string;
}

/** `GET /agents/:id/commands`: the `/` menu for one agent. */
export interface CommandCatalog {
	agentId: string;
	harness: string;
	commands: CommandEntry[];
	/** Pulsar can run commands for this agent now (in tmux, or through its API). */
	runnable: boolean;
	/** Why it can't, in words for the operator. */
	reason?: string;
	/** The installed CLI is newer than Pulsar's list of its built-in commands. */
	stale?: boolean;
}

/** Policy governing agent-to-agent control actions (`manage_agent`). */
export type AgentControlPolicy = "confirm" | "auto-owned" | "deny";

export interface AgentLineage {
	parentId: string;
	parentName?: string;
	kind: "spawn" | "fork" | "handoff";
}

export interface AgentProfile {
	id: string;
	name: string;
	harness: string | null;
	model: string | null;
	effort: string | null;
	mode: string | null;
	worktree: boolean;
	copyEnv: boolean;
	tags: string[];
	promptPrefix: string | null;
	setupCmd: string | null;
	updatedAt: number;
}

export interface ProjectPrefs {
	root: string;
	defaultProfileId: string | null;
	copyEnv: boolean;
	setupCmd: string | null;
	updatedAt: number;
}

export interface RepoScript {
	id: string;
	source: "package.json" | "Makefile" | "justfile";
	name: string;
	command: string;
	runner: string;
}

export interface ScriptRunResult {
	ok: boolean;
	exitCode: number | null;
	stdout: string;
	stderr: string;
	durationMs: number;
}

export interface TurnCheckpoint {
	id: string;
	agentId: string;
	agentName: string;
	repoRoot: string;
	turnId?: string;
	eventId?: string;
	label?: string;
	ref: string;
	commitSha: string;
	treeSha: string;
	headSha?: string;
	filesChanged: number;
	createdAt: number;
}

export interface CommitAttribution {
	sha: string;
	shortSha: string;
	repoRoot: string;
	agentId: string;
	agentName: string;
	harness: string;
	machine: string;
	branch?: string;
	turnId?: string;
	eventId?: string;
	summary?: string;
	recordedAt: number;
}

export interface FleetMachineLoad {
	id: string;
	name: string;
	online: boolean;
	totalAgents: number;
	busyAgents: number;
	needsYou: number;
	loadRatio: number;
}

export interface FleetOverlap {
	project: string;
	path: string;
	agents: { id: string; name: string; machine: string; branch?: string }[];
}

export interface FleetStatus {
	agents: {
		id: string;
		name: string;
		machine: string;
		project?: string;
		branch?: string;
		harness: string;
		state: string;
		rollingSummary?: string;
	}[];
	machines: FleetMachineLoad[];
	overlaps: FleetOverlap[];
	limits: UsageLimits | null;
}

export type ManageAgentAction =
	| "spawn"
	| "fork"
	| "handoff"
	| "stop"
	| "mode"
	| "resume"
	| "archive"
	| "unarchive"
	| "checkpoint"
	| "restore";

export interface ManageAgentParams {
	action: ManageAgentAction;
	target?: string;
	harness?: LaunchHarness;
	profile?: string;
	machine?: string;
	cwd?: string;
	branch?: string;
	base?: string;
	worktree?: boolean;
	copyEnv?: boolean;
	model?: string;
	effort?: string;
	mode?: string;
	prompt?: string;
	name?: string;
	tags?: string[];
	ref?: string;
	label?: string;
	turnId?: string;
	eventId?: string;
}

export interface ManageAgentResult {
	ok: boolean;
	action: ManageAgentAction;
	agentId?: string;
	launchId?: string;
	detail?: string;
	approvedBy?: "policy" | "operator" | "confirm";
	checkpoint?: TurnCheckpoint;
	backupCheckpoint?: TurnCheckpoint;
	filesRestored?: number;
}

export type TerminalMode = "attach" | "shell";

export interface TerminalOpenParams {
	mode?: TerminalMode;
	cols?: number;
	rows?: number;
}

export interface TerminalSessionInfo {
	id: string;
	agentId: string;
	agentName: string;
	machine: string;
	cwd: string | null;
	mode: TerminalMode;
	tmuxPane?: string | null;
	cols: number;
	rows: number;
	createdAt: number;
	alive: boolean;
	exitCode?: number | null;
}

export interface TerminalAttachInfo {
	agentId: string;
	agentName: string;
	machine: string;
	local: boolean;
	cwd: string | null;
	tmuxPane: string | null;
	tmuxSession: string | null;
}

export type RoomKind = "room" | "swarm" | "committee";

export type RoomRole =
	| "coordinator"
	| "worker"
	| "verifier"
	| "monitor"
	| "member"
	| "operator";

export interface RoomMemberInfo {
	roomSlug: string;
	memberId: string;
	memberName: string;
	role: RoomRole;
	joinedAt: number;
	lastReadSeq: number;
	harness?: string;
	status?: AgentState;
	machine?: string;
	activity?: string | null;
}

export interface RoomMessageInfo {
	id: string;
	roomSlug: string;
	seq: number;
	fromId: string;
	fromName: string;
	fromHarness?: string | null;
	fromKind: "agent" | "operator" | "system";
	body: string;
	mentions: string[];
	replyTo: string | null;
	pinned: boolean;
	createdAt: number;
}

export interface RoomSummary {
	slug: string;
	title: string;
	goal: string | null;
	kind: RoomKind;
	createdBy: string;
	createdByName: string;
	archived: boolean;
	createdAt: number;
	updatedAt: number;
	memberCount: number;
	messageCount: number;
	pinnedCount: number;
	latestMessage: RoomMessageInfo | null;
	members: RoomMemberInfo[];
}

export interface RoomDetail {
	room: RoomSummary;
	messages: RoomMessageInfo[];
	pinned: RoomMessageInfo[];
}

export type LaneTaskStatus =
	| "pending"
	| "claimed"
	| "done"
	| "failed"
	| "cancelled";

export interface LaneTaskInfo {
	id: string;
	laneSlug: string;
	title: string;
	description: string | null;
	status: LaneTaskStatus;
	priority: number;
	deps: string[];
	files: string[];
	ownerId: string | null;
	ownerName: string | null;
	leaseUntil: number | null;
	attempts: number;
	maxAttempts: number;
	result: string | null;
	error: string | null;
	createdAt: number;
	updatedAt: number;
}

export interface LaneSummary {
	slug: string;
	title: string;
	goal: string | null;
	roomSlug: string | null;
	createdBy: string | null;
	createdAt: number;
	updatedAt: number;
	archivedAt: number | null;
	counts: {
		total: number;
		pending: number;
		claimed: number;
		done: number;
		failed: number;
		cancelled: number;
	};
}

export interface LaneDetail {
	lane: LaneSummary;
	tasks: LaneTaskInfo[];
}

export interface LaneTaskInput {
	id?: string;
	title: string;
	description?: string | null;
	priority?: number;
	deps?: string[];
	files?: string[];
	maxAttempts?: number;
}

export interface LaneCreateParams {
	slug: string;
	title: string;
	goal?: string | null;
	roomSlug?: string | null;
	tasks?: LaneTaskInput[];
}

export type ScheduleKind = "cron" | "heartbeat";
export type ScheduleStatus = "active" | "paused";
export type ScheduleRunStatus = "ok" | "skipped" | "error";

export interface ScheduleInfo {
	id: string;
	name: string;
	kind: ScheduleKind;
	expr: string | null;
	intervalSec: number | null;
	target: string;
	prompt: string;
	skipIfBusy: boolean;
	status: ScheduleStatus;
	nextRunAt: number | null;
	lastRunAt: number | null;
	lastStatus: ScheduleRunStatus | null;
	lastError: string | null;
	createdBy: string | null;
	createdAt: number;
	updatedAt: number;
}

export interface ScheduleRunInfo {
	id: string;
	scheduleId: string;
	startedAt: number;
	finishedAt: number | null;
	status: ScheduleRunStatus;
	detail: string | null;
}

export interface ScheduleCreateParams {
	name: string;
	kind: ScheduleKind;
	expr?: string | null;
	intervalSec?: number | null;
	target: string;
	prompt: string;
	skipIfBusy?: boolean;
}

export interface ScheduleUpdateParams {
	name?: string;
	expr?: string | null;
	intervalSec?: number | null;
	target?: string;
	prompt?: string;
	skipIfBusy?: boolean;
}

export interface WorkflowInfo {
	name: string;
	path: string;
	description: string | null;
	size: number;
	updatedAt: number;
}

export interface WorkflowRunInfo {
	id: string;
	name: string;
	args: Record<string, unknown>;
	status: "running" | "ok" | "error" | "timeout";
	exitCode: number | null;
	stdout: string;
	stderr: string;
	startedAt: number;
	finishedAt: number | null;
	triggeredBy: string | null;
}

// Universal HITL & Command Guardrails

export type HitlKind = "choices" | "visual" | "secret";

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

export type HitlStatus = "pending" | "answered" | "dismissed" | "expired";

export interface HitlAnswer {
	text?: string;
	choiceIds?: string[];
	/** Metadata only — plaintext secret values are NEVER persisted in SQLite. */
	secretReleased?: {
		name: string;
		path: string;
		envVar?: string | null;
		expiresAt: number;
	};
}

export interface HitlRequestInfo {
	id: string;
	messageId: string;
	agentId: string;
	agentName: string;
	kind: HitlKind;
	title: string | null;
	body: string;
	payload: HitlPayload;
	status: HitlStatus;
	answer: HitlAnswer | null;
	createdAt: number;
	answeredAt: number | null;
}

export type CommandRuleAction = "deny" | "confirm" | "allow";
export type CommandRuleMatch = "prefix" | "contains" | "regex";

export interface CommandRule {
	id: string;
	pattern: string;
	match: CommandRuleMatch;
	action: CommandRuleAction;
	reason: string | null;
	enabled: boolean;
	createdAt: number;
	updatedAt: number;
}

export interface GuardrailHit {
	ruleId: string;
	pattern: string;
	action: CommandRuleAction;
	reason: string | null;
}
