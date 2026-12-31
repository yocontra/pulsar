import type {
	InteractionAnswer,
	InteractionKind,
	InteractionPrompt,
	SubagentKind,
	SubagentState,
} from "../http/wire.ts";
import type { Action, SetupContext } from "../setup-kit/actions.ts";
import type {
	NoticeColor,
	ParseState,
	TranscriptEvent,
	TranscriptSource,
	TranscriptSupport,
} from "../transcripts/types.ts";
import type {
	Agent,
	AgentStatus,
	Priority,
	ProviderDelivery,
	Registration,
} from "../types.ts";

export type { ProviderDelivery };

export interface TerminalCommandWait {
	step: number;
	commands: string[];
}

export interface Scanned {
	pidOnly?: true;
	discoveryPid?: number;
	harness: string;
	sessionId: string;
	pid: number | null;
	cwd: string | null;
	status: AgentStatus;
	/** Busy only because of background work: no turn is active. */
	betweenTurns?: boolean;
	model?: string | null;
	meta: Record<string, string>;
	waitingFor?: string | TerminalCommandWait | null;
}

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

export interface SubagentTranscript {
	source: TranscriptSource;
	parse: (chunk: string, state: ParseState) => TranscriptEvent[];
}

export interface LiveStatus {
	agent: Agent;
	status: "busy" | "idle" | "unknown";
	since: number;
}

export interface HarnessName {
	agent: Agent;
	name: string;
	source: "user" | "auto";
}

export type SessionRef = Pick<Agent, "harness" | "sessionId" | "cwd"> & {
	pid?: number | null;
	meta?: Record<string, string>;
};

export interface DeliveryResult {
	ok: boolean;
	confirmed?: boolean;
	uncertain?: boolean;
	via: string;
	detail?: string;
}

export interface IdentifyContext {
	pid: number | null;
	cwd: string;
	sessionId: string | null;
	env: NodeJS.ProcessEnv;
}

export interface Identity {
	sessionId?: string | null;
	cwd?: string | null;
	meta?: Record<string, string>;
}

import type { InterruptResult } from "../http/wire.ts";

export type { InterruptResult };

export interface InterruptOutcome {
	result: InterruptResult;
	via: string;
	detail?: string;
}

export type HookDecision =
	| {
			behavior: "allow";
			updatedPermissions?: unknown[];
			updatedInput?: Record<string, unknown>;
	  }
	| { behavior: "deny"; message: string };

export interface ServerPrompt {
	key: string;
	sessionId: string;
	kind: InteractionKind;
	tool: string;
	input: Record<string, unknown>;
	prompt: InteractionPrompt | null;
	sessionRules: string[] | null;
	data?: unknown;
	readOnly?: boolean;
	/** A native permission picker can also accept the one-time decision. */
	allowOnce?: boolean;
}

export interface ServerReply {
	decision: "allow-once" | "allow-session" | "deny" | "answer";
	answer: InteractionAnswer | null;
	note: string | null;
}

export interface PromptRef {
	promptId?: string | null;
	tool: string;
	input: Record<string, unknown>;
	createdAt: number;
	transcriptPath: string | null;
}

export type LocalAnswerCheck = (
	allowSessionStatus?: boolean,
) => boolean | Promise<boolean>;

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

/** How the liveness engine (src/service/liveness.ts) tells a session still runs. */
export interface LivenessSupport {
	/** Native evidence for some of these agents; leave an agent out to fall back. */
	probe?(agents: Agent[]): Promise<Map<string, "alive" | "dead" | "unknown">>;
	/** True when agent.pid hosts many sessions, so it proves nothing about this one. */
	sharedHost?(agent: Agent): boolean;
}

export interface HarnessDriver {
	id: string;
	label: string;
	matchProcess(args: string): boolean;
	liveness?: LivenessSupport;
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
			/** Discovery-only scans can publish verified sightings before slower fallbacks. */
			publish?: (rows: Scanned[]) => Promise<void>,
		):
			| Scanned[]
			| { sessions: Scanned[]; partial: true }
			| Promise<Scanned[] | { sessions: Scanned[]; partial: true }>;
		tracksPid?: boolean;
		/** Reports sightings only. Resume still requires checking the exact journal. */
		discoveryOnly?: boolean;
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
		pending(
			agents: Agent[],
			incomplete?: (sessionId: string, kind: ServerPrompt["kind"]) => void,
		): Promise<ServerPrompt[]>;
		reply(prompt: ServerPrompt, reply: ServerReply): Promise<boolean>;
	};
	setup?: {
		detect(path?: string): boolean;
		configured(): boolean;
		plan(ctx: SetupContext): Action[];
	};
}
