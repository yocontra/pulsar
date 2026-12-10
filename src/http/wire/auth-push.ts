import type { AgentRow, AgentSort, NeedsYou, TreeGroup } from "./agents.ts";
import type { GuardrailHit, HitlRequestInfo } from "./collab.ts";
import type { ChangesMode } from "./workspace.ts";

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
