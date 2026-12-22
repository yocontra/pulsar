import type { PushPolicy } from "../../push/policy.ts";
import type {
	AgentRow,
	AgentSort,
	NeedsYou,
	TreeGroup,
	TreeSort,
} from "./agents.ts";
import type { GuardrailHit, HitlRequestInfo } from "./collab.ts";
import type { ChangesMode } from "./workspace.ts";

export type ApprovalDecision =
	| "allow-once"
	| "allow-session"
	| "deny"
	| "answer";

export type ApprovalState =
	| "pending"
	| "awaiting-provider"
	| "provider-unconfirmed"
	| "allowed"
	| "denied"
	| "answered-locally"
	| "expired";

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

export interface InteractionQuestion {
	id: string;
	question: string;
	header?: string;
	multiSelect: boolean;
	options: InteractionOption[];
	allowOther: boolean;
	multiline?: boolean;
	secret?: boolean;
}

export interface PlanChoice {
	id: string;
	label: string;
	approves: boolean;
	feedback?: boolean;
}

export type InteractionPrompt =
	| { kind: "question"; title?: string; questions: InteractionQuestion[] }
	| {
			kind: "plan";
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

export type InteractionAnswer =
	| { kind: "question"; answers: Record<string, string[]> }
	| { kind: "plan"; choice: string; feedback?: string }
	| { kind: "confirm"; confirmed: boolean }
	| { kind: "select"; value: string }
	| { kind: "input"; value: string }
	| { kind: "cancel" };

export interface Approval {
	requestId: string;
	kind?: InteractionKind;
	prompt?: InteractionPrompt;
	answer?: InteractionAnswer;
	readOnly?: true;
	agentId: string;
	machine: string;
	tool: string;
	input: Record<string, unknown>;
	inputHash: string;
	cwd: string | null;
	branch: string | null;
	createdAt: number;
	expiresAt: number;
	state: ApprovalState;
	sessionRules: string[] | null;
	outcome?: string;
	guardrail?: GuardrailHit | null;
}

export type WebAuthnOptionsJSON = Record<string, unknown> & {
	challenge: string;
};

export type ApprovalOptions =
	| { options: WebAuthnOptionsJSON }
	| { register: true };

export interface DecideRequest {
	decision: ApprovalDecision;
	answer?: InteractionAnswer;
	note?: string;
	assertion?: Record<string, unknown>;
	inputHash?: string;
	sessionRules?: string[] | null;
}

export interface DecideResponse {
	won: boolean;
	approval: Approval;
}

export interface PasskeyRegisterOptionsRequest {
	label: string;
}

export interface PasskeyRegisterOptions {
	options: WebAuthnOptionsJSON;
}

export interface PasskeyInfo {
	id: string;
	label: string;
	createdAt: number;
	lastUsedAt: number | null;
}

export interface PasskeyList {
	items: PasskeyInfo[];
}

export interface SecurityNotice {
	kind:
		| "passkey-added"
		| "passkey-removed"
		| "enrollment"
		| "push-subscribed"
		| "pool-changed"
		| "pool-conflict"
		| "pool-reinstall"
		| "reply-failed"
		| "guardrail";
	message: string;
	node: string;
	at: number;
}

export interface PushKey {
	publicKey: string;
}

export interface PushSubscribeRequest {
	timeZone?: string;
	endpoint: string;
	keys: { p256dh: string; auth: string };
}

export type TurnKind = "finished" | "failed";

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
	turnId?: string;
	resultAt?: number;
	event?: string;
	text?: string;
	startedAt?: number;
	files?: number;
	error?: string;
}

export const TURN_NOTIFY_MODES = [
	"off",
	"errors",
	"notify",
	"sound",
	"both",
] as const;
export type TurnNotifyMode = (typeof TURN_NOTIFY_MODES)[number];

export interface PushSettingsRequest {
	policy?: Partial<Omit<PushPolicy, "categories">> & {
		categories?: Partial<PushPolicy["categories"]>;
	};
	deviceZone?: string;
	endpoint: string;
	turns?: TurnNotifyMode;
	inApp?: boolean;
	previews?: boolean;
	commandApprovals?: boolean;
}

export interface PushSettings {
	policy: PushPolicy;
	nextSendAt: number | null;
	subscribed: boolean;
	chosen: boolean;
	turns: TurnNotifyMode;
	inApp: boolean;
	previews: boolean;
	commandApprovals: boolean;
}

export interface PushText {
	title: string;
	body: string;
	tag: string;
	url: string;
}

export type PushPayload = Partial<PushText> &
	(
		| {
				kind: "approval";
				id: string;
				interaction?: true;
				badge: number;
		  }
		| { kind: "digest"; badge: number }
		| { kind: "security"; badge: number }
		| {
				kind: "finished" | "failed";
				ref: string;
				sound?: true;
		  }
		| { kind: "limit"; level: number; reached?: true }
	);

export interface AttentionItem {
	id: string;
	kind: NeedsYou["reason"];
	agent: AgentRow;
	title: string;
	createdAt: number;
	approval?: Approval;
	hitl?: HitlRequestInfo;
	terminal?: TerminalPrompt;
}

export interface TerminalPrompt {
	why: "expired" | "not-sent";
	commands?: string[];
	approval?: Approval;
	hitl?: HitlRequestInfo;
}

export interface AttentionList {
	recentApprovals?: Approval[];
	items: AttentionItem[];
	total: number;
}

export interface UserSessionInfo {
	id: string;
	device: string;
	node: string;
	createdAt: number;
	expiresAt: number;
	lastUsedAt: number;
}

export interface SessionOptionsResponse {
	requestId: string;
	options: unknown;
}

export interface SessionVerifyResponse {
	token: string;
	session: UserSessionInfo;
}

export interface PasskeyRegisterResponse extends PasskeyInfo {
	token: string;
	session: UserSessionInfo;
}

export interface Subscription {
	expanded: string[];
	window: { group: TreeGroup; filter?: string; sort?: TreeSort } | null;
	session: string | null;
	query: string | null;
	results: {
		selector: string;
		sort?: AgentSort;
		offset?: number;
		limit?: number;
	} | null;
	receipts: string[];
	changes?: { agent: string; mode: ChangesMode } | null;
	subagents?: string[];
	queue?: string[];
	git?: string[];
}

export interface ApiErrorBody {
	error: { code: string; message: string };
}
