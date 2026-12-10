import type {
	InteractionAnswer,
	InteractionKind,
	InteractionPrompt,
	SubagentKind,
	SubagentState,
} from "../http/wire.ts";
import type { Action, SetupContext } from "../setup/actions.ts";
import type {
	NoticeColor,
	ParseState,
	TranscriptEvent,
	TranscriptSource,
	TranscriptSupport,
} from "../transcripts/types.ts";
import type { Agent, AgentStatus, Priority, Registration } from "../types.ts";

export interface TerminalCommandWait {
	step: number;
	commands: string[];
}

/** Live session found on disk or through a harness API. */
export interface Scanned {
	discoveryPid?: number;
	harness: string;
	sessionId: string;
	pid: number | null;
	cwd: string | null;
	status: AgentStatus;
	model?: string | null;
	meta: Record<string, string>;
	waitingFor?: string | TerminalCommandWait | null;
}

/** Subagent found under an agent; all fields bounded and treated as untrusted data. */
export interface FoundSubagent {
	historyOnly?: boolean;
	qwenBackgroundTask?: boolean;
	codexTaskAddress?: string;
	conversationTitle?: string;
	key: string;
	ompRootId?: string;
	ompTaskKey?: string;
	name: string;
	kind: SubagentKind;
	color?: NoticeColor | null;
	agentType: string | null;
	description: string | null;
	state: SubagentState;
	requiresAction?: boolean;
	waitStatus?: AgentStatus;
	startedAt: number;
	updatedAt: number;
	finishedAt: number | null;
	parentMessagePath?: string;
	callId: string | null;
	parentKey: string | null;
	sessionId: string | null;
	file: string | null;
	fileAvailable?: boolean;
	model?: string | null;
	cwd?: string | null;
	acpCancel?: boolean;
	acpPrompt?: boolean;
	acpSteer?: boolean;
	acpCommands?: boolean;
	controlsRevision?: string;
	direct?: boolean;
}

/** Where one subagent's transcript is, and how to read it. */
export interface SubagentTranscript {
	source: TranscriptSource;
	parse: (chunk: string, state: ParseState) => TranscriptEvent[];
}

/** A driver's reading of one agent's status, and since when (ms). */
export interface LiveStatus {
	agent: Agent;
	status: "busy" | "idle";
	since: number;
}

/** A session name a driver read for an agent (see `names` and src/harnesses/names.ts). */
export interface HarnessName {
	agent: Agent;
	name: string;
	source: "user" | "auto";
}

/** The parts of an agent a driver reads to find its model or session log. */
export type SessionRef = Pick<Agent, "harness" | "sessionId" | "cwd"> & {
	/** The agent's process, when known (pi and omp find their open session file by it). */
	pid?: number | null;
	/** The agent's meta: `resumeKey` names the host session of a pid-keyed agent. */
	meta?: Record<string, string>;
};

/** An identity created before handing input to its provider. */
export interface ProviderDelivery {
	threadId: string;
	inputId: string;
}

export interface DeliveryResult {
	ok: boolean;
	/** A provider read confirmed that the exact input reached its turn. */
	confirmed?: boolean;
	/** Delivery may have succeeded. Replaying this input can duplicate it. */
	uncertain?: boolean;
	via: string;
	detail?: string;
}

/** What the MCP server knows about itself when it asks its harness who it serves. */
export interface IdentifyContext {
	/** pid of the harness process (the MCP server's ancestor); null when not found. */
	pid: number | null;
	/** The MCP server's own folder. */
	cwd: string;
	/** `PULSAR_SESSION_ID` when set: keep it, but still look up the rest. */
	sessionId: string | null;
	env: NodeJS.ProcessEnv;
}

/** What the harness says about the session. Fields left undefined keep the defaults. */
export interface Identity {
	sessionId?: string | null;
	/** The session's folder; null claims no folder yet. */
	cwd?: string | null;
	/** Adapter hints for the daemon, e.g. Claude's inbox socket. */
	meta?: Record<string, string>;
}

/**
 * One AI-coding-agent harness. Everything pulsar knows about a harness lives
 * in its driver; every member except `id`, `label` and `matchProcess` is
 * optional, and a harness with none of them is pull-only and still works.
 */
import type { InterruptResult } from "../http/wire.ts";

export type { InterruptResult };

export interface InterruptOutcome {
	result: InterruptResult;
	/** How it was attempted, e.g. `codex-app-server`, `tmux-escape`. */
	via: string;
	detail?: string;
}

/**
 * What a permission hook prints for its harness: allow (maybe with session
 * rules or a changed input, which is how Claude's interactive tools take an
 * answer) or deny with a message the model reads.
 */
export type HookDecision =
	| {
			behavior: "allow";
			updatedPermissions?: unknown[];
			updatedInput?: Record<string, unknown>;
	  }
	| { behavior: "deny"; message: string };

/** A prompt pending on a harness's own server (`serverInteractions`). */
export interface ServerPrompt {
	/** The harness's own id for it; stable while it is pending. */
	key: string;
	sessionId: string;
	kind: InteractionKind;
	/** The tool or action asking (`shell`, `question`). */
	tool: string;
	/** Permission: what is asked about, shown exactly. */
	input: Record<string, unknown>;
	prompt: InteractionPrompt | null;
	/** Permission: what "Allow for session" covers; null offers Allow once only. */
	sessionRules: string[] | null;
	/** Driver-private: what `reply` needs. */
	data?: unknown;
	/** Shown in the app but answered only on the agent's own screen (Codex). */
	readOnly?: boolean;
}

/** The app's answer to a server prompt. */
export interface ServerReply {
	decision: "allow-once" | "allow-session" | "deny" | "answer";
	answer: InteractionAnswer | null;
	note: string | null;
}

/** One relayed permission prompt, as a driver's local-answer probe sees it. */
export interface PromptRef {
	/** Native user turn that owns this permission prompt. */
	promptId?: string | null;
	tool: string;
	input: Record<string, unknown>;
	createdAt: number;
	/** The harness's own transcript for the session, when the hook named it. */
	transcriptPath: string | null;
}

/**
 * Watches one prompt for an answer given on the agent's own screen. Called
 * about twice a second while the prompt is pending; true once the local
 * prompt was answered (allowed there, or anything that is not this hook).
 */
export type LocalAnswerCheck = (
	allowSessionStatus?: boolean,
) => boolean | Promise<boolean>;

/** Light `*-ident.ts` slice used by the MCP server, hook, and extension. */
export type HarnessIdent = Pick<
	HarnessDriver,
	| "id"
	| "label"
	| "matchProcess"
	| "identify"
	| "onSessionReady"
	| "lateSession"
	| "currentSession"
	| "toolSessions"
	| "extension"
	| "cliArgs"
>;

export interface SavedNativeSession {
	cwd: string | null;
	name?: string;
	lastSeen: number;
	sessionFile?: string;
}

export interface HarnessDriver {
	id: string;
	label: string;
	matchProcess(args: string): boolean;
	onSessionReady?(registration: Registration): Promise<void>;
	identify?(ctx: IdentifyContext): Promise<Identity>;
	lateSession?: {
		find(
			reg: Registration,
			exclude: ReadonlySet<string>,
		): Promise<string | null>;
		adopt(reg: Registration, sessionId: string | null): Promise<void>;
	};
	currentSession?(reg: Registration): Promise<string | null>;
	cliArgs?: boolean;
	toolSessions?: {
		sessionId(meta: Record<string, unknown> | undefined): string | null;
		cwd(sessionId: string): Promise<string | null>;
	};
	scan?: {
		intervalMs: number;
		sessions(
			knownPids?: readonly number[],
		):
			| Scanned[]
			| { sessions: Scanned[]; partial: true }
			| Promise<Scanned[] | { sessions: Scanned[]; partial: true }>;
		tracksPid?: boolean;
	};
	liveStatus?: {
		intervalMs: number;
		read(agents: Agent[]): Promise<LiveStatus[]>;
	};
	names?: {
		intervalMs: number;
		read(agents: Agent[]): Promise<HarnessName[]>;
	};
	activity?(agent: Agent): Promise<string | null>;
	subagents?: {
		stamp?(agent: Agent): Promise<string | null>;
		list(agent: Agent): Promise<FoundSubagent[]>;
		archive?(agent: Agent, key?: string): Promise<FoundSubagent[]>;
		transcript?(
			agent: Agent,
			sub: FoundSubagent,
		): Promise<SubagentTranscript | null>;
		direct?: boolean;
		interruptBySession?: boolean;
		invocationHook?: boolean;
	};
	verifyWakeHost?(
		pid: number,
		sessionId: string,
	): Promise<{ cwd: string | null } | null>;
	push?: {
		canPush(agent: Agent): boolean;
		canSteer?(agent: Agent): boolean;
		deliver(
			agent: Agent,
			text: string,
			priority: Priority,
			fromName: string,
			reserve?: (identity: ProviderDelivery | null) => boolean,
		): Promise<DeliveryResult>;
	};
	canInterrupt?(agent: Agent): boolean;
	interrupt?(agent: Agent): Promise<InterruptOutcome>;
	tmuxPane?(agent: Agent): Promise<string | null>;
	extension?: {
		isHost(argv: string): boolean;
		idleEvents: string[];
	};
	model?(agent: SessionRef): string | null | Promise<string | null>;
	sessionLog?(agent: SessionRef): string | Promise<string>;
	transcript?: TranscriptSupport<SessionRef>;
	searchSessions?(terms: string[]): Promise<{ id: string; name: string }[]>;
	readSession?(sessionId: string): Promise<SavedNativeSession | null>;
	nativeResume?: {
		valid(id: string): boolean;
		args(id: string, session: SavedNativeSession): string[] | null;
		loaded?(id: string, cwd: string): Promise<"idle" | "busy" | null>;
	};
	approvals?: {
		watch(
			agent: Pick<Agent, "sessionId" | "pid" | "cwd">,
			prompt: PromptRef,
		): LocalAnswerCheck;
	};
	interactions?: {
		classify(
			tool: string,
			input: Record<string, unknown>,
		): InteractionPrompt | null;
		decide(
			prompt: InteractionPrompt,
			input: Record<string, unknown>,
			answer: InteractionAnswer,
		): HookDecision;
	};
	serverInteractions?: {
		intervalMs: number;
		pending(agents: Agent[]): Promise<ServerPrompt[]>;
		reply(prompt: ServerPrompt, reply: ServerReply): Promise<boolean>;
	};
	setup?: {
		detect(path?: string): boolean;
		configured(): boolean;
		plan(ctx: SetupContext): Action[];
	};
}
