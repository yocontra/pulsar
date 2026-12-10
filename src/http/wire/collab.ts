import type { AgentState } from "./agents.ts";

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

export interface InboxRoomSummary {
	slug: string;
	title: string;
	kind: RoomKind;
	unread: number;
	pinnedCount: number;
	latestPinnedPreview?: string;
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
	warnings?: string[];
}

export interface LaneClaimDepResult {
	id: string;
	title: string;
	result: string | null;
}

export type LaneClaimStatus =
	| "claimed"
	| "completed"
	| "all_claimed"
	| "dependency_blocked"
	| "empty"
	| "not_created";

export interface LaneActiveClaimInfo {
	taskId: string;
	title: string;
	ownerId: string | null;
	ownerName: string | null;
	claimedAt: number;
	heartbeatAgeSec: number;
	ownerAlive: boolean;
}

export interface LaneBlockedTaskInfo {
	taskId: string;
	title: string;
	waitingOnDeps: string[];
}

export interface LaneClaimContext {
	goal: string | null;
	roomSlug: string | null;
	counts: LaneSummary["counts"] & { ready?: number; blocked?: number };
	laneStatus?: LaneClaimStatus;
	activeClaims?: LaneActiveClaimInfo[];
	blockedTasks?: LaneBlockedTaskInfo[];
	pinnedContract: string[];
	depResults: LaneClaimDepResult[];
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
	contract?: string | null;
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
