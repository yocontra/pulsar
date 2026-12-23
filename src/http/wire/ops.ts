import type { Priority, Receipt } from "../../types.ts";
import type { LaunchHarness } from "./workspace.ts";
export type UsagePeriod = "24h" | "7d" | "30d" | "90d";

export type ContextTierTokens = Pick<
	UsageTokens,
	"input" | "output" | "cacheRead" | "cacheWrite5m" | "cacheWrite1h"
>;

export interface UsageTokens {
	longContext?: ContextTierTokens;
	input: number;
	inputUnspecified?: number;
	cacheRead: number;
	cacheWrite5m: number;
	cacheWrite1h: number;
	cacheWriteUnspecified?: number;
	output: number;
	records: number;
}

export type UsageTokenSource = "reported" | "local" | "unavailable";
export type UsageCostSource =
	| "reported"
	| "estimated"
	| "local"
	| "unavailable";

export interface UsageRow extends UsageTokens {
	machine: string;
	harness: string;
	model: string;
	t: number;
	cost: number | null;
	tokenSource?: UsageTokenSource;
	costSource?: UsageCostSource;
}

export interface UsagePrice {
	model: string;
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite5m: number;
	cacheWrite1h: number;
	source: "default" | "custom";
}

export interface UsageReport {
	period: UsagePeriod;
	from: number;
	to: number;
	bucket: "hour" | "day";
	rows: UsageRow[];
	sessions: { machine: string; harness: string; count: number }[];
	machines: { id: string; name: string; error: string | null }[];
	prices: UsagePrice[];
	scannedAt: number | null;
	scanning: boolean;
	limits?: (LimitState & { machine: string })[];
	limitSettings?: LimitSettings;
}

export interface AgentUsage {
	period?: { firstHour: number; lastHour: number };
	byModel?: {
		model: string;
		cost: number | null;
		records: number;
		totalTokens?: number;
	}[];
	agent: string;
	tokens: UsageTokens;
	cost: number | null;
	providerEstimate?: true;
	pricedSubtotal?: number;
	tokenSources?: UsageTokenSource[];
	costSources?: UsageCostSource[];
	context: { used: number; window: number | null } | null;
	model: string | null;
	limits?: LimitState[];
}

export interface LimitState {
	harness: string;
	account: string;
	window: string;
	label: string;
	usedPercent: number | null;
	reached: boolean;
	cached?: true;
	resetsAt: number | null;
	at: number;
	plan: string | null;
}

export interface UsageLimits {
	limits: (LimitState & { machine: string })[];
	settings: LimitSettings;
}

export interface LimitSettings {
	enabled: boolean;
	thresholds: number[];
}

export interface LimitWarning {
	harness: string;
	label: string;
	level: number;
	reached: boolean;
	usedPercent: number | null;
	resetsAt: number | null;
}

export type DiagLevel = "ok" | "note" | "bad";

export interface DiagCheck {
	group: string;
	level: DiagLevel;
	text: string;
	fix: string | null;
}

export interface DiagHarness {
	id: string;
	label: string;
	version: string | null;
	configured: boolean;
}

export interface DiagFacts {
	tailscale: {
		state: string;
		version: string | null;
		dnsName: string | null;
		magicDns: boolean | null;
	} | null;
	certDays: number | null;
	harnesses: DiagHarness[];
}

export interface LocalDiagnostics {
	version: string;
	platform: string;
	uptimeS: number;
	agents: number;
	eventLoop: { p99: number; max: number; stalls: number } | null;
	checks: DiagCheck[];
	facts: DiagFacts;
	checkedAt: number;
}

export interface MachineDiagnostics {
	machineId: string;
	name: string;
	self: boolean;
	version: string | null;
	report: LocalDiagnostics | null;
	error: string | null;
	upgrade: string | null;
	pending: boolean;
}

export interface DiagnosticsReport {
	machines: MachineDiagnostics[];
	newest: string | null;
}

export type QueueState =
	| "steering"
	| "idle"
	| "next-turn"
	| "held"
	| "retrying"
	| "offline"
	| "sending";

export interface QueueItem {
	messageId: string;
	agentId: string;
	from: { id: string; name: string };
	mine: boolean;
	body: string;
	priority: Priority;
	createdAt: number;
	state: QueueState;
	detail: string | null;
	attempt: number;
	dueAt: number | null;
	where: "home" | "outbox";
	canWithdraw: boolean;
	canPromote: boolean;
	canEdit: boolean;
	why: { withdraw?: string; promote?: string; edit?: string };
}

export interface QueueList {
	agentId: string;
	items: QueueItem[];
	/** A sentence for the person: some messages could not be loaded. */
	partial?: string | null;
	/** The stable reason for `partial`, for programs. */
	partialCode?: "no_links" | "machine_silent" | null;
}

export interface QueueActResult {
	ok: true;
	receipt: Receipt | null;
}

export interface ModeOption {
	id: string;
	label: string;
	hint?: string;
}

export interface AgentModes {
	goal?: {
		objective: string;
		status:
			| "active"
			| "paused"
			| "blocked"
			| "budget_limited"
			| "usage_limited";
		tokensUsed?: number;
		tokenBudget?: number;
		timeUsedSeconds?: number;
		checks?: number;
		lastCheck?: string;
	};
	agentId: string;
	codexPlan?: { id: string; text: string };
	modes: ModeOption[];
	current: string | null;
	live: boolean;
	canSwitch: boolean;
	reason?: string;
	note?: string;
	yolo?: boolean;
	canYolo?: boolean;
	/** Provider details for the effective YOLO state. */
	permissionPolicy?: string;
	nativeYolo?: boolean;
	policyLive?: boolean;
	collaborationMode?: string;
}

export interface YoloResult {
	agentId: string;
	yolo: boolean;
	approvedPending: number;
	awaitingProvider?: number;
}

export type ControlOutcome =
	| "ok"
	| "unsupported"
	| "busy"
	| "blocked"
	| "failed";

export interface ControlResult {
	agentId: string;
	result: ControlOutcome;
	via: string;
	detail?: string;
	mode?: string | null;
}

export type CommandSource = "builtin" | "project" | "user" | "plugin" | "agent";

export interface CommandEntry {
	terminalOnly?: boolean;
	name: string;
	description: string;
	source: CommandSource;
	skill?: boolean;
	args?: string;
	argumentChoices?: { value: string; label: string }[];
	currentArgument?: string;
	dialog?: boolean;
	plugin?: string;
}

export interface CommandCatalog {
	agentId: string;
	harness: string;
	commands: CommandEntry[];
	runnable: boolean;
	reason?: string;
	stale?: boolean;
}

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
	expectedPid?: number;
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
