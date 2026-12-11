import type { Priority, Receipt } from "../../types.ts";
import type { LaunchHarness } from "./workspace.ts";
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
	/** Daemon-level YOLO auto-approve is active for this session and its subagents. */
	yolo?: boolean;
	/** Pulsar can intercept and auto-approve permissions for this session. */
	canYolo?: boolean;
}

/** `POST /agents/:id/yolo` response. */
export interface YoloResult {
	agentId: string;
	yolo: boolean;
	approvedPending: number;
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
