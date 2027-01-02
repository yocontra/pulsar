import { randomBytes } from "node:crypto";
import { access, realpath } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { parseAddress, parseWaitTarget, stripAgentPrefix } from "../address.ts";
import { canConvert } from "../convert/harnesses.ts";
import { nativeSessionFile } from "../convert/locate.ts";
import { ClientErrors } from "../diagnostics/client-errors.ts";
import {
	type LocalDiagnosticsDeps,
	LocalDiagnosticsRunner,
} from "../diagnostics/local.ts";
import { diagnosticsList, machineDiagnostics } from "../diagnostics/pool.ts";
import { execStats } from "../exec.ts";
import { laneDetailText } from "../format.ts";
import { gitInfoAsync } from "../git.ts";
import { runGit, worktreeRoot } from "../git-write.ts";
import { conversationTitle } from "../harnesses/acp-session-info.ts";
import { attachedDriver, DRIVERS, driverFor } from "../harnesses/index.ts";
import { cleanPrompt, KINDS } from "../harnesses/interactions.ts";
import { KIMI_CHILD, KIMI_SESSION } from "../harnesses/kimi-state.ts";
import { paneOf } from "../harnesses/pane.ts";
import { activeOmpKey } from "../harnesses/pi-sessions.ts";
import type {
	InterruptOutcome,
	LocalAnswerCheck,
	PromptRef,
} from "../harnesses/types.ts";
import { HostedCatalog, hostedReport } from "../hosted/catalog.ts";
import {
	unavailableHostedDetail,
	viewHostedDetail,
} from "../hosted/details.ts";
import { readHosted } from "../hosted/providers.ts";
import { hostedDetailParams, hostedPageParams } from "../hosted/wire.ts";
import { HostedWrites } from "../hosted/writes.ts";
import type {
	AgentUsage,
	AskRequest,
	AskResponse,
	DiagnosticsReport,
	GitSuggestParams,
	HitlPayload,
	IntegrationsStatus,
	MachineDiagnostics,
	SendDone,
	StopResult,
	TerminalAttachInfo,
	TerminalOpenParams,
	TerminalSessionInfo,
	UsagePeriod,
	UsageReport,
} from "../http/wire.ts";
import { daemonLog } from "../log.ts";
import {
	cleanMachineName,
	hostMachineName,
	tailscaleName,
} from "../machine.ts";
import { type TailnetStatus, TailscaleTailnet } from "../net/tailnet.ts";
import { inspectRoot, stateDir } from "../paths.ts";
import { nativeProvider, type PresenceProvider } from "../presence/native.ts";
import { pidAlive } from "../processes.ts";
import { RemoteMcpOAuthStore } from "../remote-mcp/oauth.ts";
import { RemoteMcpTokenStore } from "../remote-mcp/tokens.ts";
import { fail, RpcError } from "../rpc.ts";
import type { Store } from "../store.ts";
import { isAutoTag } from "../tags.ts";
import { sessionOfPane, type TmuxOptions } from "../tmux.ts";
import type { ResolvedTranscript } from "../transcripts/tailer.ts";
import {
	type Agent,
	type AppStatus,
	type Message,
	PROTOCOL_VERSION,
	type Priority,
	type PublicAgent,
	type Receipt,
	type Registration,
} from "../types.ts";
import { usesInlineImagePrompt } from "../upload-images.ts";
import { Usage, type UsageOptions } from "../usage/index.ts";
import { VERSION } from "../version.ts";
import { Acting } from "./acting.ts";
import { AgentControl } from "./agent-control.ts";
import { AppApi } from "./app.ts";
import {
	type ApprovalRequest,
	Approvals,
	type InteractionAdapter,
	type InteractionRequest,
} from "./approvals.ts";
import { withoutTranscriptText } from "./ask-core.ts";
import { Attachments } from "./attachments.ts";
import { authorize, authorizePluginRpc, isOp, type Op } from "./authorize.ts";
import {
	agentIdOf,
	type Caller,
	OPERATOR_ID,
	type Principal,
	principalLabel,
} from "./caller.ts";
import type { CatalogPorts } from "./catalog.ts";
import { CatchUp } from "./catch-up.ts";
import { Changes } from "./changes.ts";
import { CheckpointService } from "./checkpoints.ts";
import { ClaudeChildHooks } from "./claude-child-hooks.ts";
import { type ControlPorts, Controls } from "./controls.ts";
import { Deliveries, type DeliveryConfig } from "./delivery.ts";
import { EnrollGate } from "./enroll.ts";
import { EventBus, type ServiceEvents } from "./events.ts";
import { Files, fileWriteParams } from "./files.ts";
import { getForgesStatus, saveForgesConfig } from "./forges.ts";
import { GitOps } from "./git.ts";
import {
	type CommandRuleInput,
	GuardrailsService,
	guardrailDenial,
} from "./guardrails.ts";
import { HitlService } from "./hitl.ts";
import { Inspector, inspectInput } from "./inspector.ts";
import { Interest } from "./interest.ts";
import { IssueOps } from "./issues.ts";
import { Jobs, LagMonitor } from "./jobs.ts";
import { LanesService } from "./lanes.ts";
import {
	type LaunchDeps,
	Launches,
	type NativeConversation,
} from "./launch.ts";
import { INTERVALS, LIMITS } from "./limits.ts";
import { getLlmStatus, saveLlmConfig, suggestGitText } from "./llm.ts";
import { Lookup } from "./lookup.ts";
import { Mailbox } from "./mailbox.ts";
import { BACKFILL_MS, MessageSearch } from "./message-search.ts";
import { NativeHookStops } from "./native-hook-stops.ts";
import { OutgoingPreviews } from "./outgoing-previews.ts";
import { Passkeys, SqlitePasskeyStore } from "./passkeys.ts";
import { PiChildren } from "./pi-children.ts";
import {
	CompositePool,
	isLocalSubagentId,
	isRemote,
	type PoolView,
	splitAddress,
	splitSubagentId,
} from "./pool.ts";
import { PoolAdmin } from "./pool-admin.ts";
import { PoolMembers } from "./pool-members.ts";
import { PrReviewOps } from "./pr-review.ts";
import { UserPreferences } from "./preferences.ts";
import { Presence } from "./presence.ts";
import { continuePurges, resumePurges } from "./protect-session.ts";
import { Push, type PushOptions } from "./push.ts";
import { clean as cleanCopy, clip as clipCopy } from "./push-copy.ts";
import { Queue } from "./queue.ts";
import { Registry, type SetIdentityInput } from "./registry.ts";
import { RoomService } from "./rooms.ts";
import { Router } from "./router.ts";
import { acpInteractionChild, handleAcpBindRpc } from "./rpc/acp-bind.ts";
import {
	bindAntigravityChildWakeRpc,
	bindNativeChildRpc,
	handleAntigravityHookRpc,
} from "./rpc/antigravity-hooks.ts";
import {
	APP_LANE_ACTIONS,
	APP_SCHED_ACTIONS,
	handleManageRpc,
	hasManageMethod,
	parseAgentAddr,
	releaseHitlSecretFromApp,
	respondHitlFromApp,
} from "./rpc/manage.ts";
import { SchedulesService } from "./schedules.ts";
import { ServerInteractions } from "./server-interactions.ts";
import {
	archiveAddress,
	conversationScope,
	SessionHistory,
} from "./session-history.ts";
import { SessionPresenceTracker } from "./session-presence.ts";
import { Sessions } from "./sessions.ts";
import { SessionSharing } from "./sharing.ts";
import { Subagents } from "./subagents.ts";
import { TerminalManager, type TerminalManagerOptions } from "./terminals.ts";
import {
	driverMissing,
	driverTranscript,
	subagentMissing,
	type TranscriptMissing,
	Transcripts,
} from "./transcripts.ts";
import { Turns } from "./turns.ts";
import { UserSessions } from "./user-sessions.ts";
import {
	clampInt,
	defined,
	isRecord,
	optBool,
	optNullableStr,
	optStr,
	optStrs,
	toPublic,
} from "./util.ts";
import { Views } from "./views.ts";
import { Waiters } from "./waiters.ts";
import { WatchersService } from "./watchers.ts";
import { workPatch } from "./work-patch.ts";
import { WorkflowsService } from "./workflows.ts";
import {
	detectEnvFiles,
	detectRepoScripts,
	runRepoScript,
} from "./workspace-detect.ts";

export {
	Acting,
	type ActingHandler,
	type ActTarget,
	actDigest,
} from "./acting.ts";
export {
	ALL_OPS,
	authorize,
	authorizeForwarded,
	FED_OPS,
	HTTP_OPS,
	type Op,
} from "./authorize.ts";
export type { Caller, Principal } from "./caller.ts";
export type { RelyingParty } from "./passkeys.ts";

type Obj = Record<string, unknown>;
type RpcCtx = { claudeChild: Agent | undefined; callerId: string | null };
type RpcHandler = (s: PulsarService, c: Caller, p: Obj, ctx: RpcCtx) => unknown;

const errMsg = (e: unknown) => (e as Error).message;
const rec = (v: unknown): Obj => (isRecord(v) ? v : {});

const EXTENSION_TIMEOUT_MS = 3000;
const ATTACHMENTS_GC_MS = 6 * 60 * 60 * 1000;

export class Interrupts {
	readonly hooks: NativeHookStops;
	private readonly registry: Registry;
	private readonly sessions: Sessions;
	private readonly store: Store;
	private pending = new Map<
		string,
		{ agentId: string; resolve: (o: InterruptOutcome) => void }
	>();

	constructor(deps: { registry: Registry; sessions: Sessions; store: Store }) {
		this.registry = deps.registry;
		this.sessions = deps.sessions;
		this.store = deps.store;
		this.hooks = new NativeHookStops(deps.store);
	}

	can(agent: Agent): boolean {
		return this.registry.canStop(agent);
	}

	async stop(
		principal: Principal,
		agentId: string,
		child?: Agent,
	): Promise<StopResult> {
		const agent = child ?? this.registry.deliveryAgent(agentId);
		if (!agent || agent.status === "gone")
			fail("not_found", `no agent ${agentId}`);
		let outcome: InterruptOutcome;
		try {
			outcome = await this.run(agent);
		} catch (e) {
			outcome = { result: "unsupported", via: "error", detail: errMsg(e) };
		}
		this.store.audit({
			principal: principalLabel(principal),
			op: "stop",
			target: agent.id,
			detail: [outcome.result, outcome.via, outcome.detail]
				.filter(Boolean)
				.join(" · "),
			ok: outcome.result !== "unsupported",
		});
		return { agentId: agent.id, ...outcome };
	}

	private run(agent: Agent): Promise<InterruptOutcome> {
		const unsup = (via: string, detail: string) =>
			Promise.resolve<InterruptOutcome>({ result: "unsupported", via, detail });
		if (!this.can(agent))
			return unsup(agent.harness, "This session has no supported Stop target");
		const owner =
			agent.meta.acpChild === "1" ? agent.meta.subagentOf! : agent.id;
		const ext = this.sessions.extensionFor(owner);
		if (ext) {
			const requestId = randomBytes(8).toString("base64url");
			return new Promise((resolve) => {
				const timer = setTimeout(() => {
					this.pending.delete(requestId);
					resolve({
						result: "pending",
						via: "extension",
						detail: "The extension did not confirm whether the turn stopped.",
					});
				}, EXTENSION_TIMEOUT_MS);
				timer.unref?.();
				this.pending.set(requestId, {
					agentId: owner,
					resolve: (o) => {
						clearTimeout(timer);
						resolve(o);
					},
				});
				ext.emit("interrupt", {
					requestId,
					...(owner !== agent.id ? { childSessionId: agent.sessionId } : {}),
				});
			});
		}
		const root = this.registry.nativeStopRoot(agent);
		if (root) return this.hooks.request(agent, root);
		const driver = attachedDriver(agent);
		if (
			this.registry.claudeTurnStops.can(agent) &&
			!driver?.canInterrupt?.(agent)
		)
			return this.registry.claudeTurnStops.request(agent);
		if (!driver?.interrupt)
			return unsup(
				driver?.id ?? agent.harness,
				"this harness cannot be interrupted from outside",
			);
		return driver.interrupt(agent);
	}

	answer(agentId: string, p: Obj) {
		const id = String(p.requestId ?? "");
		const waiting = this.pending.get(id);
		if (!waiting || waiting.agentId !== agentId) return { ok: false };
		this.pending.delete(id);
		const r = p.result;
		const okRes = r === "interrupted" || r === "not-running" || r === "pending";
		waiting.resolve({
			result: okRes ? r : "unsupported",
			via: "extension",
			...(typeof p.detail === "string" ? { detail: p.detail } : {}),
		});
		return { ok: true };
	}
}

export interface ServiceOptions {
	store: Store;
	scan?: boolean;
	search?: { off?: boolean; engine?: "fts5" | "memory"; backfillMs?: number };
	serviceMode?: boolean;
	appStatus?: () => AppStatus;
	machine?: string;
	onShutdown?: () => void;
	transcripts?: {
		pollMs?: number;
		resolveMs?: number;
		resolve?: (agent: Agent) => ResolvedTranscript | null;
		missing?: (agent: Agent) => TranscriptMissing;
	};
	attachments?: { dir?: () => string };
	inspectDir?: () => string;
	controls?: { ports?: Partial<ControlPorts>; catalog?: Partial<CatalogPorts> };
	issues?: { prLookup?: boolean };
	changes?: { pollMs?: number; debounceMs?: number };
	usage?: UsageOptions & { intervalMs?: number; scan?: boolean };
	push?: Pick<PushOptions, "send" | "now"> & { keyFile?: string };
	turns?: { graceMs?: number };
	pool?: { mirror?: string };
	launch?: Partial<
		Pick<LaunchDeps, "tmux" | "shell" | "command" | "timing" | "send">
	>;
	presence?: {
		native?: PresenceProvider | null;
		timeoutMs?: number;
		terminal?: EnrollGate | null;
	};
	approvals?: {
		timeoutMs?: number;
		pollMs?: number;
		probe?: (agent: Agent, prompt: PromptRef) => LocalAnswerCheck | null;
		adapter?: (agent: Agent) => InteractionAdapter | null;
		answerable?: () => boolean;
		appServed?: () => boolean;
		appStarting?: () => boolean;
		now?: () => number;
	};
	delivery?: Partial<DeliveryConfig>;
	serverInteractions?: boolean;
	diagnostics?: Pick<LocalDiagnosticsDeps, "doctor" | "home" | "now">;
	terminals?: TerminalManagerOptions;
	schedulerIntervalMs?: number;
}

const appCaller = (user: { login: string; name?: string }): Caller => ({
	principal: {
		kind: "human",
		login: user.login,
		node: "",
		verified: true,
		...(user.name ? { name: user.name } : {}),
	},
	closed: new AbortController().signal,
	emit: () => {},
});

export class PulsarService {
	readonly store: Store;
	readonly sharing: SessionSharing;
	readonly sessionPresence = new SessionPresenceTracker();
	readonly preferences: UserPreferences;
	readonly events = new EventBus();
	readonly sessions = new Sessions();
	readonly piChildren = new PiChildren(this);
	readonly waiters = new Waiters();
	readonly registry: Registry;
	readonly router: Router;
	readonly mailbox: Mailbox;
	readonly deliveries: Deliveries;
	readonly transcripts: Transcripts;
	readonly changes: Changes;
	readonly subagents: Subagents;
	readonly claudeChildHooks: ClaudeChildHooks;
	readonly interrupts: Interrupts;
	readonly acting: Acting;
	readonly attachments: Attachments;
	readonly files: Files;
	readonly inspector: Inspector;
	readonly controls: Controls;
	readonly launches: Launches;
	readonly agentControl: AgentControl;
	readonly checkpoints: CheckpointService;
	readonly terminals: TerminalManager;
	private readonly tmuxOpts: TmuxOptions | undefined;
	readonly git: GitOps;
	readonly issues: IssueOps;
	readonly prReview: PrReviewOps;
	readonly queue: Queue;
	readonly passkeys: Passkeys;
	readonly userSessions: UserSessions;
	readonly rooms: RoomService;
	readonly lanes: LanesService;
	readonly workflows: WorkflowsService;
	readonly schedules: SchedulesService;
	readonly watchers: WatchersService;
	readonly hitl: HitlService;
	readonly guardrails: GuardrailsService;
	readonly ask: Lookup;
	readonly usage: Usage;
	readonly history: SessionHistory;
	readonly ompSessions = new WeakMap<
		Agent,
		{ reported: string; file?: string }
	>();
	readonly ompReads = new WeakMap<Agent, Promise<void>>();
	readonly hosted = new HostedCatalog();
	readonly remoteMcpTokens: RemoteMcpTokenStore;
	readonly remoteMcpOAuth: RemoteMcpOAuthStore;
	onRemoteMcpRevoke: (tokenId: string) => void = () => {};
	pluginApi?: {
		list: () => unknown;
		enable: (id: string) => Promise<unknown>;
		disable: (id: string) => Promise<unknown>;
		setRootUi: (id: string | null) => Promise<unknown>;
		reload: (id?: string) => Promise<unknown>;
		summary?: () => unknown;
	};
	private readonly pluginRpcs = new Map<
		string,
		{
			access: "terminal" | "operator" | "agent" | "any";
			handler: (
				params: Record<string, unknown>,
				ctx: { principal: Principal; signal: AbortSignal; caller?: Caller },
			) => unknown | Promise<unknown>;
		}
	>();
	private readonly pluginMcpTools = new Map<
		string,
		{
			pluginId: string;
			name: string;
			title: string;
			description: string;
			inputSchema: Readonly<Record<string, unknown>>;
			access: "agent" | "operator" | "any";
			readOnly?: boolean;
			handler: (
				args: Record<string, unknown>,
				ctx: { principal: Principal; signal: AbortSignal },
			) => unknown | Promise<unknown>;
		}
	>();
	private readonly poolEntries = new Map<string, PoolView>();
	private readonly compositePool = new CompositePool();
	readonly diagnostics: { local: LocalDiagnosticsRunner };
	readonly clientErrors = new ClientErrors();
	private readonly usageOpts: ServiceOptions["usage"];
	readonly messages: MessageSearch;
	readonly app: AppApi;
	readonly approvals: Approvals;
	readonly push: Push;
	readonly interest: Interest;
	readonly turns: Turns;
	readonly catchUp: CatchUp;
	readonly poolMembers: PoolMembers;
	readonly poolAdmin: PoolAdmin;
	readonly presence: Presence;
	poolStatus: () => Promise<TailnetStatus | null> = async () =>
		new TailscaleTailnet(7337).status();
	onPoolForget: (machineId: string) => void = () => {};
	onPoolChange: () => void = () => {};
	readonly serviceMode: boolean;
	readonly appStatus: () => AppStatus;
	private readonly scan: boolean;
	private readonly searchBackfillMs: number;
	private readonly schedulerIntervalMs?: number;
	private readonly serverPrompts: ServerInteractions | null;
	private readonly onShutdown: () => void;
	private timers: NodeJS.Timeout[] = [];
	readonly jobs = new Jobs();
	readonly lag = new LagMonitor(() => this.jobs.running());
	private lastActivity = Date.now();
	private tails = new WeakSet<Caller>();
	private follows = new WeakMap<Caller, Set<string>>();
	private readonly fixedMachine: boolean;
	private stopped = false;

	get isStopped() {
		return this.stopped;
	}
	shutdown() {
		this.onShutdown();
	}

	constructor(opts: ServiceOptions) {
		this.store = opts.store;
		this.remoteMcpTokens = new RemoteMcpTokenStore(this.store);
		this.remoteMcpOAuth = new RemoteMcpOAuthStore(this.store);
		this.checkpoints = new CheckpointService(this.store);
		this.sharing = new SessionSharing(this.store);
		this.preferences = new UserPreferences(this.store);
		this.sharing.setCallbacks({
			onElevation: (ev) => this.events.emit("elevation", ev),
			onChat: (ev) => this.events.emit("sessionChat", ev),
		});
		this.sessionPresence.onChange = (session, viewers) => {
			this.events.emit("presence", { session, viewers });
		};
		this.scan = opts.scan ?? true;
		this.schedulerIntervalMs = opts.schedulerIntervalMs;
		this.searchBackfillMs = opts.search?.backfillMs ?? BACKFILL_MS;
		this.serviceMode = opts.serviceMode ?? false;
		this.appStatus = opts.appStatus ?? (() => ({ state: "off" }));
		this.onShutdown =
			opts.onShutdown ?? (() => setTimeout(() => process.exit(0), 50).unref());
		this.fixedMachine = Boolean(opts.machine);
		this.registry = new Registry({
			store: this.store,
			sessions: this.sessions,
			events: this.events,
			waiters: this.waiters,
			machine: opts.machine
				? cleanMachineName(opts.machine)
				: hostMachineName(),
		});
		this.subagents = new Subagents({
			resolveArchive: (id) => this.history.resolve(id),
			registry: this.registry,
			events: this.events,
		});
		this.wireSubagents();
		const coreDeps = {
			store: this.store,
			registry: this.registry,
			events: this.events,
		};
		const resolveSubagent = (id: string) =>
			this.subagents.resolveLocalTarget(id);
		this.claudeChildHooks = new ClaudeChildHooks({
			registry: this.registry,
			store: this.store,
			agentFor: (id) => this.subagents.agentFor(id),
			refresh: (id) => this.subagents.refresh(id),
		});
		this.subagents.managedInbox = (parent, key) =>
			parent.meta.acpToolScope === "1" &&
			this.claudeChildHooks.managedInbox(
				this.sessions.extensionFor(parent.id),
				key,
			);
		this.subagents.hookCanDeliver = (parent, key) =>
			this.claudeChildHooks.isActive(parent, key);
		this.subagents.hookIdentity = (child) =>
			this.claudeChildHooks.applyIdentity(child);
		this.router = new Router({
			...coreDeps,
			sessions: this.sessions,
			waiters: this.waiters,
			resolveSubagent,
		});
		this.subagents.onNativeHookIdle = (child) => {
			void this.router.releaseNextTurn(child);
		};
		const busDeps = {
			...coreDeps,
			router: this.router,
			waiters: this.waiters,
			resolveSubagent,
		};
		this.mailbox = new Mailbox(busDeps);
		this.guardrails = new GuardrailsService({
			store: this.store,
			onEvent: (ev) => this.events.emit("guardrails", ev),
		});
		this.hitl = new HitlService({
			store: this.store,
			onEvent: (ev) => this.events.emit("hitl", ev),
		});
		this.mailbox.hitl = this.hitl;
		this.rooms = new RoomService(busDeps);
		this.rooms.setBeforeSendRunner((ctx) =>
			this.mailbox.runBeforeSendHooks(ctx),
		);
		this.mailbox.rooms = this.rooms;
		this.lanes = this.createLanes();
		this.mailbox.lanes = this.lanes;
		this.workflows = new WorkflowsService({ store: this.store });
		this.schedules = this.createSchedules();
		this.watchers = this.createWatchers();
		this.deliveries = new Deliveries({
			...coreDeps,
			router: this.router,
			waiters: this.waiters,
			...defined({ config: opts.delivery }),
		});
		this.router.onHandoff = (m, agent, r) =>
			this.deliveries.handedOff(m, agent, r);
		this.router.onTerminalReceipt = (r) => {
			this.store.setDelivery(r.messageId, r.agentId, { dueAt: null });
			this.deliveries.settle(r.messageId, r);
		};
		this.mailbox.onRead = (agent, messages) =>
			this.deliveries.readFromInbox(agent, messages);
		const onRelayBack = (label: string, run: () => Promise<unknown>) => {
			void run().catch((e) => {
				if (!this.registry.closed) daemonLog(`${label}: ${e}`);
			});
		};
		this.registry.onGone = (agent) => {
			this.waiters.resolveChildrenGone(agent.id);
			this.subagents.parentGone(agent);
			this.deliveries.gone(agent);
			if (!this.stopped && !this.registry.closed)
				this.lanes.reclaimOwner(agent.id, "disconnected / gone");
		};
		this.registry.onBack = (agent) =>
			onRelayBack("delivery after discovery failed", async () => {
				await this.deliveries.back(agent);
				if (this.registry.closed) return;
				if (this.router.canPush(agent))
					await this.router.flushQueued(
						agent,
						this.deliveries.config.maxAttempts,
					);
				else await this.router.releaseNextTurn(agent);
			});
		this.registry.onRelease = (agent) =>
			onRelayBack("delivery after accepting messages failed", async () => {
				await this.router.flushQueued(
					agent,
					this.deliveries.config.maxAttempts,
				);
				if (!this.registry.closed)
					await this.router.releaseHeld(
						agent,
						this.deliveries.config.maxAttempts,
					);
			});
		this.passkeys = new Passkeys(new SqlitePasskeyStore(this.store));
		this.approvals = new Approvals({
			...coreDeps,
			...opts.approvals,
			passkeys: this.passkeys,
			guardrails: this.guardrails,
			probe:
				opts.approvals?.probe ??
				((agent, prompt) =>
					driverFor(agent.harness)?.approvals?.watch(agent, prompt) ?? null),
			adapter:
				opts.approvals?.adapter ??
				((agent) => driverFor(agent.harness)?.interactions ?? null),
		});
		this.serverPrompts =
			(opts.serverInteractions ?? this.scan)
				? new ServerInteractions({
						registry: this.registry,
						approvals: this.approvals,
						children: (h) => this.subagents.serverPromptChildren(h),
					})
				: null;
		this.userSessions = new UserSessions({
			store: this.store,
			passkeys: this.passkeys,
		});
		this.interrupts = new Interrupts({ ...coreDeps, sessions: this.sessions });
		this.acting = new Acting({
			...coreDeps,
			passkeys: this.passkeys,
			machineId: () => this.machineId,
			machine: () => this.machine,
			relay: () => this.registry.pool,
			commandChild: async (id) =>
				!!(await this.subagents.resolveCommandTarget(id)),
			attachmentChild: async (id) =>
				!!(await this.subagents.resolveLocalTarget(id)),
		});
		const poolDeps = {
			registry: this.registry,
			acting: this.acting,
			pool: () => this.registry.pool,
		};
		this.git = new GitOps({
			...poolDeps,
			onCommit: (agent, sha, message) =>
				this.checkpoints.recordExplicitCommit(agent, sha, message),
		});
		this.prReview = new PrReviewOps(poolDeps);
		this.queue = new Queue({
			...coreDeps,
			resolveChild: async (id, as) =>
				this.subagents.deliveryTarget(await this.subagents.get(id, as)),
			router: this.router,
			deliveries: this.deliveries,
			acting: this.acting,
		});
		this.presence = new Presence({
			native:
				opts.presence?.native !== undefined
					? opts.presence.native
					: nativeProvider(),
			terminal:
				opts.presence?.terminal !== undefined
					? opts.presence.terminal
					: new EnrollGate(),
			approvals: this.approvals,
			registry: this.registry,
			store: this.store,
			...(opts.presence?.timeoutMs
				? { timeoutMs: opts.presence.timeoutMs }
				: {}),
		});
		this.poolMembers = new PoolMembers(this.store, opts.pool?.mirror ?? null);
		this.poolAdmin = new PoolAdmin({
			members: this.poolMembers,
			store: this.store,
			events: this.events,
			presence: this.presence,
			machine: () => this.machine,
			status: () => this.poolStatus(),
			onForget: (id) => this.onPoolForget(id),
			onChange: () => this.onPoolChange(),
		});
		this.interest = new Interest({ store: this.store });
		this.push = new Push({
			...coreDeps,
			keyFile: opts.push?.keyFile ?? (() => join(stateDir(), "vapid.json")),
			attention: () => this.app.views.attention(),
			pendingFor: (id) => this.approvals.pendingFor(id),
			...defined({ send: opts.push?.send, now: opts.push?.now }),
		});
		const history = new SessionHistory(this.store, this.registry.machine);
		this.history = history;
		this.registry.onSessionClosed = (agent) => {
			this.approvals.sessionClosed(agent);
			history.remember(agent);
		};
		this.registry.sharedVersion = () => this.sharing.version;
		this.app = new AppApi({
			history,
			archivedModel: (agent) =>
				this.usage.sessionModel(agent.harness, agent.sessionId),
			registry: this.registry,
			store: this.store,
			mailbox: this.mailbox,
			views: new Views({
				registry: this.registry,
				store: this.store,
				machineId: () => this.machineId,
				approvalFor: (id) => this.approvals.current(id),
				hitlFor: (id) => this.hitl.latestPendingForAgent(id),
				expiredBefore: (agent, since) =>
					this.approvals.expiredBefore(agent, since),
				canStop: (agent) => this.interrupts.can(agent),
				subagents: (id) => this.subagents.counts(id),
				taskProgress: (id) => this.transcripts?.taskProgress(id),
				version: () =>
					this.subagents.version +
					this.sharing.version +
					(this.transcripts?.checklistVersion ?? 0),
			}),
			machine: () => ({ id: this.machineId, name: this.machine }),
			subagents: this.subagents,
			sharing: this.sharing,
			sessionPresence: this.sessionPresence,
			preferences: this.preferences,
			forwardedAttachments: (login, parent, child, refs, session) =>
				this.attachments.forwardLines(login, parent, child, refs, session),
		});
		this.acting.onActed = (id) => {
			if (id) this.interest.note(id);
		};
		this.app.onOperatorSend = (ids) => {
			for (const id of ids) this.interest.note(id);
		};
		this.app.checklistFor = (id) => this.transcripts?.checklist(id);
		this.launches = this.createLaunches(history, opts.launch);
		const resolveTranscript = opts.transcripts?.resolve ?? driverTranscript;
		this.issues = new IssueOps({
			registry: this.registry,
			pool: () => this.registry.pool,
			resolve: resolveTranscript,
			prLookup: opts.issues?.prLookup ?? this.scan,
			firstMessage: this.scan || !!opts.transcripts?.resolve,
		});
		this.transcripts = new Transcripts(
			(id) => {
				if (isLocalSubagentId(id)) return this.subagents.transcriptAgent(id);
				const agent = this.registry.find(id);
				if (agent && !agent.id.includes("/"))
					return agent.status === "gone"
						? (history.get(archiveAddress(agent) ?? id) ?? agent)
						: agent;
				return history.get(id);
			},
			{
				...opts.transcripts,
				previews: new OutgoingPreviews(this.store),
				onActivity: (id, at) => this.registry.recordActivity(id, at),
				onInput: (id, message, attempt) =>
					this.store.confirmTranscriptDelivery(id, message, attempt),
				isHomeAddress: (id) => id.startsWith(`${this.machineId}/`),
				resolve: (agent) =>
					agent.meta.subagentOf
						? this.subagents.transcript(agent)
						: resolveTranscript(agent),
				ensure: (id) =>
					isLocalSubagentId(id)
						? this.subagents.readRow(id)
						: history.recover(id),
				missing: (agent) =>
					opts.transcripts?.missing?.(agent) ??
					(agent.meta.subagentOf
						? subagentMissing(agent)
						: opts.transcripts?.resolve
							? "not_found"
							: driverMissing(agent)),
			},
		);
		this.catchUp = new CatchUp(this.store);
		this.turns = this.createTurns(
			history,
			resolveTranscript,
			opts.turns?.graceMs,
		);
		this.subagents.onTurnEnded = (child) => this.turns.childEnded(child);
		this.changes = new Changes(
			(id) => {
				if (id === OPERATOR_ID) return this.registry.operator();
				const agent = this.registry.find(id);
				return agent && !agent.id.includes("/") ? agent : undefined;
			},
			{
				...opts.changes,
				machineId: this.machineId,
				child: {
					resolve: async (id) =>
						(await this.subagents.row(id))
							? this.subagents.agentFor(id)
							: undefined,
					page: (id, cursor) => this.transcripts.page(id, cursor),
					stamp: async (id) => {
						const s = await this.transcripts.source(id);
						return s?.kind === "file"
							? JSON.stringify([s.path, s.identity, s.revision])
							: (s?.kind ?? null);
					},
				},
				store: this.store,
				...(this.scan || opts.transcripts?.resolve
					? { transcript: resolveTranscript }
					: {}),
				activity: (id, fn) => this.transcripts.subscribe(id, () => fn()),
			},
		);
		const localAgent = (id: string) => {
			const agent = this.registry.find(id);
			return agent && !agent.id.includes("/") ? agent : undefined;
		};
		this.attachments = new Attachments({
			forwardScope: (parent, child, expected) =>
				this.subagents.attachmentForwardScope(parent, child, expected),
			uploaded: (...args) => this.store.uploadedImages(...args),
			imageDelivery: (id) => {
				const target = this.registry.find(id);
				return target
					? usesInlineImagePrompt(target.meta, !!this.sessions.extensionFor(id))
						? "inline"
						: "path"
					: undefined;
			},
			rememberImage: (...args) => this.store.saveUploadedImage(...args),
			dir: opts.attachments?.dir ?? (() => join(stateDir(), "attachments")),
			isLocal: (id) => !!this.registry.get(id),
			machineId: () => this.machineId,
		});
		this.inspector = this.createInspector(opts.inspectDir);
		this.controls = new Controls({
			modelChanged: (agent, model) => this.registry.confirmModel(agent, model),
			store: this.store,
			hasAntigravityHook: (agent) => this.registry.hasNativeHook(agent),
			checkGuardrail: (cmd) => this.guardrails.evaluate(cmd),
			yolo: {
				get: (id) => this.approvals.isYolo(id),
				set: (id, enabled, actor) => this.approvals.setYolo(id, enabled, actor),
			},
			invokeSkill: (agent, prompt, user) =>
				this.app.invokeSkill(agent, prompt, user),
			lookup: localAgent,
			commandChild: (id) => this.subagents.resolveCommandTarget(id),
			machineId: () => this.machineId,
			sessions: this.sessions,
			acting: this.acting,
			...opts.controls,
		});
		this.ask = new Lookup({
			views: this.app.views,
			transcripts: this.transcripts,
			pool: () => this.registry.pool,
		});
		this.agentControl = new AgentControl({
			store: this.store,
			registry: this.registry,
			approvals: this.approvals,
			inspector: this.inspector,
			controls: this.controls,
			events: this.events,
			sessionHistory: () => history,
			conversation: (as, id) =>
				this.nativeConversation(as, id, (x) => history.get(x)),
			checkpoints: this.checkpoints,
			machineName: () => this.machine,
			launchStart: (actor, machine, launchParams) =>
				this.launches.launch(actor, machine, launchParams),
			stopAgent: (principal, id) => this.stopAgent(principal, id),
			controlTimeoutMs: opts.approvals?.timeoutMs,
		});
		this.usageOpts = opts.usage;
		this.tmuxOpts = opts.launch?.tmux;
		this.terminals = new TerminalManager({
			tmux: opts.launch?.tmux,
			...opts.terminals,
		});
		this.files = new Files(async (id) => {
			const address = splitAddress(id);
			if (address && address.machineId !== this.machineId) return undefined;
			const localId = address?.localId ?? id;
			const owner = isLocalSubagentId(localId)
				? await this.subagents.readRow(localId)
				: (localAgent(localId) ?? (await history.resolve(localId)));
			if (owner?.id === localId)
				return { cwd: owner.cwd && isAbsolute(owner.cwd) ? owner.cwd : null };
		});
		this.registerActingHandlers(history, localAgent);
		this.usage = new Usage(this.store, opts.usage);
		this.usage.scanner.onStored = () =>
			this.events.emit("usage", { at: Date.now() });
		this.messages = new MessageSearch({
			archivedId: async (id) => {
				const known = this.registry.get(id);
				const key = known ? archiveAddress(known) : id;
				return key ? (await history.resolve(key))?.id : undefined;
			},
			savedCandidates: (limit, before) =>
				history.search(
					"",
					this.registry.live().map((a) => archiveAddress(a) ?? a.id),
					limit,
					before,
				),
			savedRow: (id) => {
				const saved = history.get(id);
				return saved
					? { ...this.app.views.row(saved), archived: true }
					: undefined;
			},
			store: this.store,
			transcripts: this.transcripts,
			registry: this.registry,
			views: this.app.views,
			...(opts.search?.engine ? { engine: opts.search.engine } : {}),
			off: opts.search?.off ?? false,
		});
		if (!this.messages.off) {
			this.transcripts.tailer.tap = this.messages.tap;
			this.app.extraFeatures = () => ["search", "search-saved"];
		}
		this.diagnostics = {
			local: new LocalDiagnosticsRunner({
				...opts.diagnostics,
				daemon: () => {
					const lag = this.lag.stats();
					return {
						agents: this.registry.live().length,
						eventLoop: { p99: lag.p99, max: lag.max, stalls: lag.stalls },
					};
				},
			}),
		};
	}

	private wireSubagents() {
		this.registry.hasNativePiChildren = (agent) => this.piChildren.has(agent);
		this.registry.markedShared = (agent) => this.sharing.marked(agent);
		this.subagents.piHostRows = (agent, key) =>
			this.piChildren.list(agent, key);
		this.registry.onAttentionChange = (id) => {
			const child = isLocalSubagentId(id)
				? id
				: this.subagents.aliasTarget(id)?.id;
			const parent = child && splitSubagentId(child)?.parentId;
			if (parent && !this.registry.closed) void this.subagents.refresh(parent);
		};
		this.registry.onNativeHookChange = (agent) => {
			void this.subagents.refresh(agent.id);
		};
		this.registry.discoveredSubagents = () => this.subagents.addressable();
		this.registry.discoveredSubagent = (id) => this.subagents.localTarget(id);
		this.registry.approvalSubagent = (id) => {
			const child = this.subagents.agentFor(id);
			return child?.meta.acpChild === "1"
				? child
				: this.subagents.serverPromptChild(id);
		};
		this.registry.observedSubagent = (id) => this.subagents.observedAgent(id);
		this.registry.observedSubagents = () => this.subagents.observedAgents();
		this.subagents.onObserved = (child) => {
			if (child.status === "idle") this.waiters.resolveIdle(child);
			else this.waiters.resolveGone(child);
		};
		this.registry.nativeSubagentAliases = () => this.subagents.nativeAliases();
		this.registry.nativeSubagentTarget = (id) => this.subagents.aliasTarget(id);
	}

	private createLanes() {
		return new LanesService({
			store: this.store,
			hitl: this.hitl,
			isOwnerAlive: (ownerId) => {
				if (ownerId === OPERATOR_ID || ownerId.startsWith("user:")) return true;
				const a = this.registry.find(ownerId);
				if (!a || a.status === "gone") return false;
				if (a.pid && !pidAlive(a.pid)) {
					this.registry.markGone(a);
					return false;
				}
				return true;
			},
			onEvent: (ev) => {
				this.events.emit("lane", ev);
				this.waiters.takeLane(
					ev.slug,
					ev.action,
					ev.taskId,
					this.lanes.laneWaitState(ev.slug),
				);
			},
			onRoomNotice: (roomSlug, body) => {
				void this.rooms
					.post(this.registry.operator(), roomSlug, { body, priority: "fyi" })
					.catch(() => {});
			},
			onPinContract: (roomSlug, body, title, caller) => {
				const sender =
					(caller.id ? this.registry.find(caller.id) : undefined) ??
					this.registry.operator();
				void this.rooms
					.post(sender, roomSlug, { title, kind: "swarm", body, pinned: true })
					.catch(() => {});
			},
		});
	}

	private createWatchers() {
		return new WatchersService({
			store: this.store,
			events: this.events,
			execute: async (w, ev) => {
				const rendered = `${w.prompt}\n\n[watcher:${w.id}] ${ev.eventKey}`;
				if (w.target.startsWith("workflow:")) {
					const r = await this.workflows.run(
						w.target.slice(9),
						{ watcherId: w.id, event: ev.event, eventKey: ev.eventKey },
						{ triggeredBy: `watcher:${w.id}` },
					);
					return {
						status: r.status === "ok" ? "ok" : "error",
						detail: (r.stdout || r.stderr || `exit ${r.exitCode ?? 0}`).slice(
							0,
							500,
						),
					};
				}
				if (w.target.startsWith("room:")) {
					await this.rooms.post(this.registry.operator(), w.target.slice(5), {
						body: rendered,
						priority: "normal",
						provenance: { actor: `watcher:${w.id}`, source: "watcher" },
					});
					return { status: "ok", detail: `posted to ${w.target}` };
				}
				await this.mailbox.send(this.registry.operator(), {
					to: w.target,
					body: rendered,
					priority: "normal",
					replyTo: null,
					expectReply: false,
					source: "watcher",
				});
				return { status: "ok", detail: `sent to ${w.target}` };
			},
		});
	}

	private createSchedules() {
		return new SchedulesService({
			store: this.store,
			onEvent: (ev) => this.events.emit("schedule", ev),
			execute: async (s) => {
				if (s.target.startsWith("workflow:")) {
					const r = await this.workflows.run(
						s.target.slice(9),
						{ scheduleId: s.id, prompt: s.prompt },
						{ triggeredBy: s.createdBy ?? "schedule" },
					);
					return {
						status: r.status === "ok" ? "ok" : "error",
						detail:
							(r.status === "ok"
								? r.stdout.trim() || `exit ${r.exitCode ?? 0}`
								: r.stderr.trim() || `status=${r.status}`
							).slice(0, 500) || null,
					};
				}
				if (s.target.startsWith("lane:")) {
					const slug = s.target.slice(5);
					const { requeued, failed } = this.lanes.reclaimExpired(
						Date.now(),
						slug,
					);
					const d = this.lanes.get(slug);
					if (
						d?.lane.roomSlug &&
						(requeued.length || failed.length || d.lane.counts.pending > 0)
					) {
						void this.rooms
							.post(this.registry.operator(), d.lane.roomSlug, {
								body: `[schedule:${s.id}] ${s.prompt} (pending=${d.lane.counts.pending}, claimed=${d.lane.counts.claimed}, reclaimed=${requeued.length})`,
								priority: "normal",
							})
							.catch(() => {});
					}
					return {
						status: "ok",
						detail: `pending=${d?.lane.counts.pending ?? 0}, reclaimed=${requeued.length}`,
					};
				}
				if (s.skipIfBusy && s.target.startsWith("agent:")) {
					const matches = this.registry.resolveAgentAddress(
						s.target.slice(6),
						this.registry.operator(),
					);
					if (
						matches.some(
							(a) =>
								a.status === "busy" || Boolean(this.registry.needsYou(a.id)),
						)
					)
						return { status: "skipped", detail: "target agent busy" };
				}
				const res = await this.mailbox.send(this.registry.operator(), {
					to: s.target,
					body: `[schedule:${s.name}] ${s.prompt}`,
					priority: "normal",
					replyTo: null,
					expectReply: false,
				});
				return {
					status: "ok",
					detail: `sent ${res.message.id} (${res.receipts.length} recipient${res.receipts.length === 1 ? "" : "s"})`,
				};
			},
		});
	}

	/** The native session of an agent that `as` may read, for a conversion. */
	private async nativeConversation(
		as: Principal,
		id: string,
		saved: (id: string) => Agent | undefined,
	): Promise<NativeConversation> {
		const address = splitAddress(id);
		if (address && address.machineId !== this.machineId)
			fail("unsupported", "The conversation is on another machine");
		const localId = address?.localId ?? id;
		await this.app.agent(as, localId);
		const agent = this.registry.get(localId) ?? saved(localId);
		if (!agent || id.includes("/sub:") || !canConvert(agent.harness))
			fail("unsupported", "Pulsar cannot convert this conversation");
		const file = await nativeSessionFile(agent);
		if (!file) fail("not_found", "The native session file is not available");
		return { harness: agent.harness, file, name: agent.name };
	}

	private createLaunches(
		history: SessionHistory,
		launchOpts: ServiceOptions["launch"],
	) {
		return new Launches({
			savedSession: (id) => history.get(id),
			conversation: (user, id) =>
				this.nativeConversation(user, id, (x) => history.get(x)),
			registry: this.registry,
			events: this.events,
			store: this.store,
			acting: this.acting,
			machineId: () => this.machineId,
			machine: () => this.machine,
			commands: (id) => this.controls.commands(id),
			send: async (user, agentId, body, confirm) => {
				const r = (await this.app.send(user, {
					ids: [agentId],
					body,
					priority: "normal",
					expectReply: false,
					dryRun: false,
				})) as SendDone;
				const initial = r.receipts[0]?.state ?? null;
				if (!confirm || initial !== "sent") return initial;
				const until = Date.now() + 15_000;
				while (Date.now() < until) {
					const receipt = this.store.receipt(r.message.id, agentId);
					if (receipt && receipt.state !== "sent") {
						if (
							receipt.detail &&
							["nacked", "unknown", "queued", "dead"].includes(receipt.state)
						)
							throw new Error(receipt.detail);
						return receipt.state;
					}
					await new Promise((resolve) => setTimeout(resolve, 100));
				}
				throw new Error(
					"The provider did not confirm receipt of the first message.",
				);
			},
			onAgent: (id) => this.interest.note(id),
			shareAgent: (agent, user) => {
				const owner = this.sharing.homeOperator;
				if (!owner)
					fail("unsupported", "Session sharing requires a configured server");
				this.sharing.change(
					agent,
					owner,
					true,
					this.sharing.get(agent, owner).revision,
					principalLabel(user),
				);
			},
			onWorktreeCreated: async (worktreePath, checkpointRef) => {
				await this.checkpoints.applyCheckpointToWorktree(
					worktreePath,
					checkpointRef,
				);
			},
			...launchOpts,
		});
	}

	private createTurns(
		history: SessionHistory,
		resolveTranscript:
			| ((agent: Agent) => ResolvedTranscript | null)
			| typeof driverTranscript,
		graceMs?: number,
	) {
		const turnAgent = (id: string) =>
			this.registry.observedSubagent(id) ??
			this.registry.find(id) ??
			this.subagents.transcriptAgent(id) ??
			this.registry.pool?.observedSubagent?.(id);
		return new Turns({
			onBusy: (agentId) => {
				const agent = this.registry.get(agentId);
				if (agent && !agent.meta.subagentOf)
					void this.checkpoints.observeBusy(agent).catch(() => {});
			},
			onTurn: (t) => {
				const agent = turnAgent(t.agentId);
				if (!agent) return;
				history.remember(agent);
				this.catchUp.record(
					agent,
					t.at,
					t.summary ?? {},
					t.kind === "failed",
					t.conversation,
				);
				const rawSummary =
					t.summary?.text ||
					t.summary?.error ||
					(t.summary?.files
						? `Edited ${t.summary.files} file${t.summary.files === 1 ? "" : "s"}`
						: "");
				const rolling = rawSummary ? clipCopy(cleanCopy(rawSummary), 160) : "";
				if (rolling) {
					this.store.setAgentSummary(agent.id, rolling, t.summary?.turnId);
					if (!isRemote(agent) && !agent.meta.subagentOf)
						this.events.emit("agent", {
							action: "update",
							agent: this.publicAgent(agent),
						});
				}
				if (!isRemote(agent) && !agent.meta.subagentOf && agent.cwd) {
					void this.checkpoints
						.createCheckpoint(agent, {
							turnId: t.summary?.turnId,
							eventId: t.summary?.event,
							dedupe: true,
						})
						.catch(() => {});
					void this.checkpoints
						.syncCommitAttributions(agent, {
							turnId: t.summary?.turnId,
							eventId: t.summary?.event,
							...(rolling ? { summary: rolling } : {}),
						})
						.catch(() => {});
				}
			},
			events: this.events,
			registry: this.registry,
			interest: this.interest,
			lookup: turnAgent,
			resolve: (agent) =>
				agent.meta.subagentOf
					? this.subagents.transcript(agent)
					: resolveTranscript(agent),
			...(graceMs !== undefined ? { graceMs } : {}),
		});
	}

	private createInspector(inspectDir?: () => string) {
		return new Inspector({
			machine: () => this.machine,
			isRemote: (id) => {
				const a = splitAddress(id);
				return !!a && a.machineId !== this.machineId;
			},
			resolve: (ref, as) => this.resolveInspected(ref, as),
			row: (as, id) => this.app.agent(as, id),
			page: (id, cursor) => this.transcripts.page(id, cursor),
			changes: (id) => this.changes.summary(id, "worktree"),
			firstRequest: async (id) => {
				const agent = this.registry.find(id);
				return agent && !agent.id.includes("/")
					? this.issues.firstMessage(agent)
					: null;
			},
			branchCommits: async (cwd, mergeBase) => {
				const root = await worktreeRoot(cwd).catch(() => null);
				if (!root) return [];
				const r = await runGit(
					root,
					["log", "--oneline", "-n", "10", `${mergeBase}..HEAD`],
					{ mode: "read", root, timeoutMs: 4000 },
				);
				return r.ok ? r.stdout.trim().split("\n").filter(Boolean) : [];
			},
			sameFolderPeers: async (as, row) => {
				if (!row.cwd) return [];
				const targetRoot = await worktreeRoot(row.cwd).catch(() => null);
				const callerId = agentIdOf(as);
				const callerAgent = callerId ? this.registry.get(callerId) : undefined;
				const peers: Array<{ id: string; name: string; state: string }> = [];
				for (const agent of this.registry.live()) {
					if (agent.id === row.id || agent.id === callerId || !agent.cwd)
						continue;
					if (callerAgent && !this.registry.canDiscover(callerAgent, agent))
						continue;
					if (
						agent.cwd === row.cwd ||
						(targetRoot !== null &&
							(await worktreeRoot(agent.cwd).catch(() => null)) === targetRoot)
					) {
						const v = this.app.views.row(agent);
						peers.push({ id: v.id, name: v.name, state: v.state });
					}
				}
				return peers;
			},
			workPatch,
			callerCwd: (as) =>
				as.kind === "agent"
					? (this.registry.get(as.agentId)?.cwd ?? null)
					: null,
			checkpoints: (id) => ({
				checkpoints: this.store.listCheckpoints(id, 20),
				commits: this.store.listAgentCommits(id, 20),
			}),
			dir: inspectDir ?? inspectRoot,
			remote: {
				inspect: (address, input, as) => {
					if (!this.registry.pool?.inspect)
						fail("not_found", `no agent ${address}`);
					return this.registry.pool.inspect(address, input, as);
				},
				part: (address, token, name, offset, as) => {
					if (!this.registry.pool?.inspectPart)
						fail("not_found", `no agent ${address}`);
					return this.registry.pool.inspectPart(
						address,
						token,
						name,
						offset,
						as,
					);
				},
			},
		});
	}

	private registerActingHandlers(
		history: SessionHistory,
		localAgent: (id: string) => Agent | undefined,
	) {
		const reg = this.acting.register.bind(this.acting);
		const hostedWrites = new HostedWrites(this.store, undefined, (p) =>
			this.hosted.invalidate(p),
		);
		reg("hosted.write", (c) => hostedWrites.run(c.user.login, c.params));
		reg("agents.launch", (c) => this.launches.start(c.user, c.params));
		reg("attachments.upload", this.attachments.handler);
		reg("files.write", async ({ agent, params }) =>
			this.files.write(agent!, fileWriteParams(params)),
		);
		reg("settings.integrations", (c) => this.saveIntegrations(c.params));
		for (const [op, prefix, valid, label] of [
			["lanes.manage", "lanes", APP_LANE_ACTIONS, "lane"],
			["schedules.manage", "schedules", APP_SCHED_ACTIONS, "schedule"],
			["workflows.manage", "workflows", null, "workflow"],
		] as const) {
			reg(op, ({ user, params }) => {
				const p = rec(params);
				const action = String(p.action ?? "");
				if (valid && !valid.has(action))
					fail("bad_request", `Unknown ${label} action "${action}".`);
				const method = valid
					? `${prefix}.${action}`
					: `workflows.${action === "save" ? "save" : "run"}`;
				return handleManageRpc(this, method, appCaller(user), p);
			});
		}
		reg("hitl.respond", ({ user, params }) =>
			respondHitlFromApp(this, user, rec(params)),
		);
		reg("secrets.release", async ({ params }) => ({
			verified: true,
			id: String((params as { id?: unknown } | null)?.id ?? ""),
		}));
		reg("settings.guardrails", async ({ params }) => {
			const raw = (params as { rules?: unknown } | null)?.rules;
			return {
				rules: this.guardrails.saveAll(
					Array.isArray(raw) ? (raw as CommandRuleInput[]) : [],
				),
			};
		});
		reg("scripts.run", ({ agent: agentId, params }) => {
			if (!agentId) fail("bad_request", "Agent id is required.");
			const agent = localAgent(agentId);
			if (!agent?.cwd) fail("not_found", "Agent workspace folder is unknown.");
			return this.execRepoScript(agent.cwd, optStr(rec(params).scriptId) ?? "");
		});
		const agentActs: Array<
			[Parameters<Acting["register"]>[0], (p: Obj) => Obj]
		> = [
			["agents.fork", (p) => ({ ...p, action: "fork" })],
			[
				"agents.archive",
				(p) => ({ action: p.unarchive === true ? "unarchive" : "archive" }),
			],
			[
				"checkpoints.create",
				(p) => ({
					action: "checkpoint",
					...defined({
						label: optStr(p.label),
						turnId: optStr(p.turnId),
						eventId: optStr(p.eventId),
					}),
				}),
			],
			[
				"checkpoints.restore",
				(p) => {
					const ref = optStr(p.ref) ?? "";
					if (!ref) fail("bad_request", "Checkpoint ref is required.");
					return { action: "restore", ref };
				},
			],
		];
		for (const [op, build] of agentActs) {
			reg(op, ({ user, agent: id, params }) => {
				if (!id) fail("bad_request", "Agent id is required.");
				return this.agentControl.execute(appCaller(user), {
					...build(rec(params)),
					target: `agent:${id}`,
				});
			});
		}
		reg("terminal.open", async ({ user, agent: id, params }) => {
			if (!id) fail("bad_request", "Agent id is required.");
			const agent = this.registry.get(id) ?? (await history.resolve(id));
			if (!agent) fail("not_found", `no agent ${id}`);
			const p = isRecord(params) ? (params as TerminalOpenParams) : {};
			return { terminal: await this.terminals.open(user, agent, p) };
		});
	}

	private localOrSaved(id: string, as: Principal, op: Op): Agent {
		authorize(as, op, id);
		const agent = this.registry.find(id) ?? this.history.get(id);
		if (!agent) fail("not_found", `no agent ${id}`);
		return agent;
	}
	async agentScripts(id: string, as: Principal) {
		const a = this.localOrSaved(id, as, "transcript.read");
		return {
			agentId: a.id,
			scripts: a.cwd ? await detectRepoScripts(a.cwd) : [],
		};
	}
	async launchEnvFiles(cwd: string, as: Principal) {
		authorize(as, "agents");
		return cwd.trim() ? await detectEnvFiles(cwd.trim()).catch(() => []) : [];
	}
	agentCheckpoints(id: string, as: Principal) {
		const a = this.localOrSaved(id, as, "checkpoints.list");
		return { agentId: a.id, items: this.store.listCheckpoints(a.id, 30) };
	}
	agentCommits(id: string, as: Principal) {
		const a = this.localOrSaved(id, as, "git.why");
		return { agentId: a.id, items: this.store.listAgentCommits(a.id, 20) };
	}
	async gitWhy(sha: string, repoRoot: string | undefined, as: Principal) {
		authorize(as, "git.why");
		const trimmed = sha.trim();
		if (!trimmed) fail("bad_request", "Commit SHA is required.");
		const rawRoot = repoRoot?.trim() || undefined;
		const normalizedRoot = rawRoot
			? await realpath(rawRoot).catch(() => rawRoot)
			: undefined;
		return {
			attribution: this.store.getCommitAttribution(trimmed, normalizedRoot),
		};
	}

	async fleetStatus(as: Principal) {
		authorize(as, "fleet.status");
		const callerAgent =
			as.kind === "agent" ? this.registry.get(as.agentId) : undefined;
		const rows = this.registry.list("*", false, callerAgent).map((pub) => {
			const live = this.registry.find(pub.id);
			const row = live ? this.app.views.row(live) : null;
			return {
				id: pub.id,
				name: pub.name,
				machine: row?.machine ?? pub.machine ?? this.machine,
				...(pub.project ? { project: pub.project } : {}),
				...(pub.branch ? { branch: pub.branch } : {}),
				harness: pub.harness,
				state: row?.state ?? pub.status,
				...(pub.rollingSummary ? { rollingSummary: pub.rollingSummary } : {}),
			};
		});
		const mkMachine = (id: string, name: string, online: boolean) => ({
			id,
			name,
			online,
			totalAgents: 0,
			busyAgents: 0,
			needsYou: 0,
		});
		const machineMap = new Map([
			[this.machineId, mkMachine(this.machineId, this.machine, true)],
		]);
		for (const pm of this.registry.pool?.machines() ?? [])
			machineMap.set(
				pm.machineId,
				mkMachine(
					pm.machineId,
					pm.name,
					pm.link === "local" || pm.link === "tailnet" || pm.link === "upgrade",
				),
			);
		for (const r of rows) {
			const entry =
				[...machineMap.values()].find((m) => m.name === r.machine) ??
				machineMap.get(this.machineId)!;
			entry.totalAgents++;
			if (r.state === "busy") entry.busyAgents++;
			if (r.state === "needs-you") entry.needsYou++;
		}
		const machines = [...machineMap.values()].map((m) => ({
			...m,
			loadRatio:
				m.totalAgents > 0
					? Number(((m.busyAgents + m.needsYou) / m.totalAgents).toFixed(2))
					: 0,
		}));
		const projects = [
			...new Set(rows.map((r) => r.project).filter((p): p is string => !!p)),
		].slice(0, 8);
		const overlapGroups = await Promise.all(
			projects.map(async (project) => {
				try {
					const r = await this.ask.overlaps(project, undefined, as);
					return [...r.items, ...r.counterparts].map((o) => ({
						project,
						path: o.path,
						agents: o.agents.map((a) => ({
							id: a.id,
							name: a.name,
							machine: o.machine,
						})),
					}));
				} catch {
					return [];
				}
			}),
		);
		let limits = null;
		try {
			limits = this.usage.limitsView(this.machineId);
		} catch {}
		return {
			agents: rows,
			machines,
			overlaps: overlapGroups.flat().slice(0, 40),
			limits,
		};
	}

	private terminalOwner(as: Principal, requireVerified = false): string {
		authorize(as, "terminal.io");
		if (as.kind !== "human")
			fail(
				"forbidden",
				"Only the human operator may control interactive terminals.",
			);
		if (requireVerified && !as.verified)
			fail("session_required", "Terminal input requires Prove Human session.");
		return as.login;
	}
	async openTerminal(
		as: Principal,
		agentId: string,
		params: TerminalOpenParams,
		assertion?: unknown,
	): Promise<{ terminal: TerminalSessionInfo }> {
		const res = (await this.acting.run(
			as,
			"terminal.open",
			{ agent: agentId },
			params,
			assertion,
		)) as { terminal: TerminalSessionInfo };
		const addr = splitAddress(agentId);
		if (!addr || addr.machineId === this.machineId) return res;
		return {
			terminal: {
				...res.terminal,
				id: `${addr.machineId}/${res.terminal.id}`,
				agentId: `${addr.machineId}/${res.terminal.agentId}`,
			},
		};
	}
	async listTerminals(as: Principal) {
		return await this.terminals.list(this.terminalOwner(as, false));
	}
	streamTerminal(as: Principal, termId: string, signal?: AbortSignal) {
		return this.terminals.subscribe(
			termId,
			this.terminalOwner(as, false),
			signal,
		);
	}
	private async terminalAct(
		as: Principal,
		fn: (login: string) => Promise<void>,
	) {
		await fn(this.terminalOwner(as, true));
		return { ok: true as const };
	}
	writeTerminal(as: Principal, termId: string, data: string) {
		return this.terminalAct(as, (l) => this.terminals.write(termId, l, data));
	}
	resizeTerminal(as: Principal, termId: string, cols: number, rows: number) {
		return this.terminalAct(as, (l) =>
			this.terminals.resize(termId, l, cols, rows),
		);
	}
	closeTerminal(as: Principal, termId: string) {
		return this.terminalAct(as, (l) => this.terminals.close(termId, l));
	}

	async attachInfo(
		rawAgent: string,
		as: Principal,
	): Promise<TerminalAttachInfo> {
		authorize(as, "agent.attach_info");
		const trimmed = rawAgent.trim();
		if (!trimmed) fail("bad_request", "Agent name or id is required.");
		const addr = parseAddress(trimmed);
		const query =
			addr.kind === "agent" ? addr.target : stripAgentPrefix(trimmed);
		const selfAgent =
			as.kind === "agent" ? this.registry.get(as.agentId) : undefined;
		const agent =
			this.registry.find(query) ??
			(selfAgent && (selfAgent.id === query || selfAgent.name === query)
				? selfAgent
				: undefined) ??
			this.registry.resolveAgentAddress(
				query,
				selfAgent ?? this.registry.operator(),
			)[0];
		if (!agent) fail("not_found", `No agent matches "${rawAgent}".`);
		const remote = splitAddress(agent.id);
		const local = !remote || remote.machineId === this.machineId;
		const pane = local
			? await paneOf(agent, this.tmuxOpts)
			: typeof agent.meta.tmux === "string"
				? agent.meta.tmux
				: null;
		const tmuxSession =
			local && pane ? await sessionOfPane(pane, this.tmuxOpts) : null;
		return {
			agentId: agent.id,
			agentName: agent.name,
			machine: agent.machine ?? this.machine,
			local,
			cwd: agent.cwd ?? null,
			tmuxPane: pane,
			tmuxSession,
		};
	}

	async execRepoScript(cwd: string, scriptId: string) {
		if (!scriptId) fail("bad_request", "scriptId is required.");
		const script = (await detectRepoScripts(cwd)).find(
			(s) => s.id === scriptId,
		);
		const invocation = script
			? [
					script.source === "package.json"
						? `${script.runner} run ${script.name}`
						: `${script.runner} ${script.name}`,
					script.command,
				]
			: [];
		const hit = [scriptId, ...invocation]
			.map((command) => this.guardrails.evaluate(command))
			.find((h) => h?.action === "deny");
		if (hit) fail("forbidden", guardrailDenial(hit));
		return await runRepoScript(cwd, scriptId);
	}
	async suggestGit(as: Principal, agentId: string, params: GitSuggestParams) {
		authorize(as, "transcript.read", agentId);
		const agent = this.registry.get(agentId) ?? this.registry.find(agentId);
		if (!agent) fail("not_found", `no agent ${agentId}`);
		if (isRemote(agent))
			fail(
				"bad_request",
				"Open the workspace on its host to generate a draft.",
			);
		return suggestGitText(agent.cwd ?? null, params);
	}
	async integrationsStatus(): Promise<IntegrationsStatus> {
		const [llm, forges] = await Promise.all([
			getLlmStatus(),
			getForgesStatus(),
		]);
		return { llm, forges };
	}
	async saveIntegrations(params: unknown): Promise<IntegrationsStatus> {
		if (!isRecord(params))
			fail("bad_request", "integrations: expected an object");
		const llmIn = isRecord(params.llm) ? params.llm : null;
		const forgesIn = isRecord(params.forges) ? params.forges : null;
		const [llm, forges] = await Promise.all([
			llmIn
				? saveLlmConfig(
						defined({
							harness: optStr(llmIn.harness),
							clear: llmIn.clear === true ? true : undefined,
						}),
					)
				: getLlmStatus(),
			forgesIn
				? saveForgesConfig(
						defined({
							linearApiKey: optNullableStr(forgesIn.linearApiKey),
							jiraBaseUrl: optNullableStr(forgesIn.jiraBaseUrl),
							jiraEmail: optNullableStr(forgesIn.jiraEmail),
							jiraApiToken: optNullableStr(forgesIn.jiraApiToken),
						}),
					)
				: getForgesStatus(),
		]);
		return { llm, forges };
	}

	roomSender(as: Principal, op?: Op): Agent {
		if (op) authorize(as, op);
		if (as.kind === "agent")
			return this.registry.get(as.agentId) ?? this.registry.operator();
		if (as.kind === "human")
			return this.registry.user(as.login, as.node, as.verified, as.name);
		return this.registry.operator();
	}
	diagnosticsList(as: Principal): DiagnosticsReport {
		authorize(as, "diagnostics");
		return diagnosticsList(
			{ id: this.machineId, name: this.machine },
			this.registry.pool?.diagnostics ?? null,
		);
	}
	machinesKey() {
		const list = diagnosticsList(
			{ id: this.machineId, name: this.machine },
			this.registry.pool?.diagnostics ?? null,
		);
		return JSON.stringify(
			list.machines.map((m) => [m.machineId, m.name, m.version, !m.error]),
		);
	}
	machineDiagnostics(
		as: Principal,
		machineId: string,
		fresh: boolean,
	): Promise<MachineDiagnostics> {
		authorize(as, "diagnostics");
		return machineDiagnostics(
			{ id: this.machineId, name: this.machine },
			this.diagnostics.local,
			this.registry.pool?.diagnostics ?? null,
			machineId,
			as,
			fresh,
		);
	}

	async hostedTask(
		as: Principal,
		provider: unknown,
		id: unknown,
		machine?: unknown,
	) {
		authorize(as, "hosted");
		const parsed = hostedDetailParams.safeParse({ provider, id, machine });
		if (!parsed.success) fail("bad_request", "Invalid hosted task or source");
		const d = parsed.data;
		const req = {
			provider: d.provider,
			id: d.id,
			machineId: d.machine ?? this.machineId,
		};
		if (req.machineId === this.machineId) return viewHostedDetail(req);
		return (
			this.registry.pool?.hosted?.detail(
				req.provider,
				req.id,
				req.machineId,
				as,
			) ?? unavailableHostedDetail(req, "source-unreachable")
		);
	}
	async hostedTasks(as: Principal, fresh = false) {
		authorize(as, "hosted");
		const [providers, remote] = await Promise.all([
			this.hosted.observe(fresh),
			this.registry.pool?.hosted?.observe(as, fresh) ?? [],
		]);
		return hostedReport([
			{
				machineId: this.machineId,
				name: this.machine,
				state: "reachable",
				providers,
			},
			...remote,
		]);
	}
	async olderHostedTasks(as: Principal, params: unknown) {
		authorize(as, "hosted");
		const parsed = hostedPageParams.safeParse(params);
		if (!parsed.success) fail("bad_request", "Invalid hosted page or source");
		const { provider, machine, cursor } = parsed.data;
		if (machine === this.machineId) return readHosted(provider, cursor);
		return (
			this.registry.pool?.hosted?.older?.(parsed.data, as) ?? {
				state: "unavailable",
				detail: "source-unreachable",
			}
		);
	}

	usageReport(
		period: UsagePeriod,
		tzMinutes: number,
		as: Principal,
	): Promise<UsageReport> {
		authorize(as, "usage");
		return this.usage.report(
			period,
			tzMinutes,
			{ id: this.machineId, name: this.machine },
			this.registry.pool?.usage ?? null,
			as,
		);
	}
	async warnLimits(withPeers: boolean) {
		for (const w of await this.usage.limitWarnings(
			withPeers ? (this.registry.pool?.usage ?? null) : null,
		))
			this.events.emit("limit", w);
	}
	async agentUsage(id: string, as: Principal): Promise<AgentUsage> {
		authorize(as, "usage");
		const address = splitAddress(id);
		if (!address || address.machineId === this.machineId) {
			const localId = address?.localId ?? id;
			return this.usage.priceAgent(
				localId,
				await this.localAgentUsage(localId, as),
			);
		}
		const pool = this.registry.pool?.usage;
		if (!pool) fail("not_found", `no agent ${id}`);
		return this.usage.priceAgent(id, await pool.agentUsage(id, as));
	}
	async localAgentUsage(id: string, as: Principal) {
		authorize(as, "usage");
		if (splitAddress(id)) fail("not_found", `no agent ${id}`);
		const child = splitSubagentId(id);
		if (
			child?.parentId.startsWith("kimi:") &&
			KIMI_SESSION.test(child.parentId.slice(5)) &&
			KIMI_CHILD.test(child.key)
		) {
			const row = await this.subagents.readRow(id);
			const agent = row && this.subagents.transcriptAgent(id);
			if (agent?.harness !== "kimi") fail("not_found", `no agent ${id}`);
			return this.usage.localAgent({ ...agent, sessionId: id.slice(5) });
		}
		const current = this.registry.find(id);
		const agent =
			current?.status === "gone"
				? ((await this.history.resolve(id)) ?? current)
				: (current ?? (await this.history.resolve(id)));
		if (!agent) fail("not_found", `no agent ${id}`);
		return this.usage.localAgent(agent);
	}

	async askPool(q: AskRequest, as: Principal): Promise<AskResponse> {
		const excludeId = as.kind === "agent" ? as.agentId : undefined;
		const caller =
			as.kind === "agent" ? this.registry.get(as.agentId) : undefined;
		if (caller && this.registry.sharedActor(caller))
			return withoutTranscriptText(
				await this.ask.local(q, { sharedOnly: true, excludeId }),
			);
		const answer = await this.askPoolAll(q, as, excludeId);
		return as.kind === "agent" ? withoutTranscriptText(answer) : answer;
	}
	private async askPoolAll(
		q: AskRequest,
		as: Principal,
		excludeId?: string,
	): Promise<AskResponse> {
		const pool = this.registry.pool;
		if (!pool) return this.ask.local(q, { excludeId });
		const [mine, remote] = await Promise.all([
			this.ask.local(q, { localOnly: true, excludeId }),
			pool.ask(q, as),
		]);
		const matches = [...mine.matches];
		let { total, scanned } = mine;
		for (const { machineId, response } of remote.answers) {
			total += Number(response.total) || 0;
			scanned += Number(response.scanned) || 0;
			for (const m of response.matches) {
				const agent = this.registry.find(`${machineId}/${m.agent.id}`);
				if (agent)
					matches.push({
						agent: this.app.views.row(agent),
						score: Number(m.score) || 0,
						evidence: Array.isArray(m.evidence) ? m.evidence.map(String) : [],
					});
			}
		}
		matches.sort(
			(a, b) => b.score - a.score || b.agent.lastSeen - a.agent.lastSeen,
		);
		return {
			question: mine.question,
			intent: mine.intent,
			matches: matches.slice(0, Math.max(20, mine.matches.length)),
			total,
			scanned,
			...(remote.missing.length
				? { partial: true, missing: remote.missing }
				: {}),
		};
	}

	attachPool(pool: PoolView | null) {
		if (pool === null) {
			this.poolEntries.delete("__direct__");
		} else {
			this.poolEntries.set("__direct__", pool);
		}
		this.syncPoolView();
	}

	attachPluginPool(pluginId: string, pool: PoolView | null): () => void {
		if (pool === null) {
			this.poolEntries.delete(pluginId);
			this.syncPoolView();
			return () => {};
		}
		this.poolEntries.set(pluginId, pool);
		this.syncPoolView();
		return () => {
			if (this.poolEntries.get(pluginId) === pool) {
				this.poolEntries.delete(pluginId);
				this.syncPoolView();
			}
		};
	}

	private syncPoolView() {
		let pool: PoolView | null = null;
		if (this.poolEntries.size === 1) {
			pool = this.poolEntries.values().next().value ?? null;
		} else if (this.poolEntries.size > 1) {
			for (const existing of this.compositePool.list()) {
				if (!this.poolEntries.has(existing.id)) {
					this.compositePool.delete(existing.id);
				}
			}
			for (const [id, entry] of this.poolEntries) {
				this.compositePool.set(id, entry);
			}
			pool = this.compositePool;
		}
		this.registry.pool = pool;
		this.subagents.pool = pool;
		this.transcripts.remote = pool?.transcripts ?? null;
		this.changes.remote = pool?.changes ?? null;
		this.attachments.remote = this.files.remote = pool?.attachments ?? null;
		this.controls.remote = pool?.controls ?? null;
		this.approvals.remote = pool?.approvals ?? null;
		this.terminals.remote = pool?.terminals ?? null;
		this.events.emit("pool", { machineId: null });
	}

	start() {
		this.store.recoverNativeHookReceipts();
		this.approvals.expireStale();
		resumePurges(this.store);
		void this.hitl.sweepExpired();
		for (const s of [
			this.push,
			this.turns,
			this.queue,
			this.lag,
			this.watchers,
			this.workflows,
		])
			s.start();
		const jobs = this.jobs;
		const add = (k: string, ms: number, fn: () => unknown, runNow = false) =>
			jobs.every(k, ms, fn, runNow ? { runNow: true } : undefined);
		add("purge-protected", 60_000, () => continuePurges(this), true);
		add("native-hooks", 2_000, () => this.registry.refreshNativeHooks(), true);
		if (this.scan) {
			// A slow startup must not stretch the next presence or status check to a minute.
			for (const { id, scan } of this.registry.scanners())
				jobs.every(
					`scan:${id}`,
					scan.intervalMs,
					() => this.registry.runScan(id, scan),
					{ runNow: true, maxIntervalMs: scan.intervalMs },
				);
			// Include unopened sessions after restart, even when message indexing is off.
			add(
				"refresh:transcript-times",
				5000,
				async () => {
					for (const a of this.registry.live()) {
						const source = await this.transcripts
							.source(a.id)
							.catch(() => null);
						if (source?.kind === "file")
							this.registry.recordActivity(a.id, source.mtimeMs);
					}
				},
				true,
			);
			const poll = <T>(
				key: string,
				hid: string,
				ms: number,
				read: (live: Agent[]) => Promise<T[]>,
				apply: (r: T) => void,
			) =>
				jobs.every(
					key,
					ms,
					async () => {
						const live = this.registry
							.all()
							.filter(
								(a) =>
									a.harness === hid &&
									a.meta.acp !== "1" &&
									a.status !== "gone",
							);
						if (live.length) for (const r of await read(live)) apply(r);
					},
					{ maxIntervalMs: ms },
				);
			for (const d of DRIVERS) {
				if (d.liveStatus)
					poll(
						`status:${d.id}`,
						d.id,
						d.liveStatus.intervalMs,
						d.liveStatus.read,
						(r) => this.registry.applyLiveStatus(r.agent, r.status, r.since),
					);
				if (d.names)
					poll(`names:${d.id}`, d.id, d.names.intervalMs, d.names.read, (r) =>
						this.registry.applyHarnessName(r.agent, r.name, r.source),
					);
			}
		}
		if (this.serverPrompts) {
			for (const d of DRIVERS) {
				const si = d.serverInteractions;
				if (si)
					add(`interactions:${d.id}`, si.intervalMs, () =>
						this.serverPrompts?.poll(d.id, si),
					);
			}
		}
		if (
			this.usageOpts?.scan ??
			(this.scan &&
				process.env.NODE_ENV !== "test" &&
				process.env.PULSAR_USAGE_SCAN !== "0")
		) {
			add(
				"usage",
				this.usageOpts?.intervalMs ?? INTERVALS.usageMs,
				async () => {
					await this.usage.scanner.scan();
					await this.warnLimits(false);
				},
				true,
			);
			add("limits:pool", INTERVALS.limitsPoolMs, () =>
				this.push.hasSubscriptions() ? this.warnLimits(true) : undefined,
			);
		}
		const baseJobs: Array<[string, number, () => unknown, boolean?]> = [
			["sweep", INTERVALS.sweepMs, () => this.registry.sweep()],
			[
				"subagents",
				INTERVALS.subagentsMs,
				async () => {
					if (this.scan)
						await this.subagents.sweep(this.waiters.childParents());
					else
						for (const p of this.waiters.childParents())
							await this.subagents.refresh(p);
				},
			],
			["delivery", this.deliveries.config.tickMs, () => this.deliveries.tick()],
			["refresh:git", INTERVALS.refreshGitMs, () => this.registry.refreshGit()],
			["refresh:prs", INTERVALS.refreshPrsMs, () => this.registry.refreshPrs()],
			[
				"refresh:models",
				INTERVALS.refreshModelsMs,
				async () => {
					await Promise.all(
						this.registry
							.live()
							.filter((a) => this.ompSessions.has(a))
							.map((a) => this.verifyOmpSession(a)),
					);
					await this.registry.refreshModels();
				},
			],
			["refresh:issues", INTERVALS.refreshPrsMs, () => this.issues.refresh()],
			[
				"prune",
				INTERVALS.pruneMs,
				() => this.store.prune(Date.now(), LIMITS.messageRetentionMs),
			],
			["search:prune", INTERVALS.pruneMs, () => this.messages.prune()],
		];
		if (this.scan) {
			baseJobs.push(
				[
					"refresh:activity",
					INTERVALS.subagentsMs,
					() => this.registry.refreshActivity(),
				],
				[
					"attachments:gc",
					ATTACHMENTS_GC_MS,
					() => this.attachments.gc(),
					true,
				],
			);
		}
		if (this.messages.off) this.messages.index.clear();
		else
			baseJobs.push([
				"search:backfill",
				this.searchBackfillMs,
				() => this.messages.backfill(),
			]);
		if (this.scan || (this.schedulerIntervalMs ?? 0) > 0) {
			baseJobs.push([
				"schedules:tick",
				this.schedulerIntervalMs ?? 5000,
				() => {
					// Not awaited: a workflow can run for minutes.
					this.schedules.tick().catch((e) => {
						if (!this.stopped) daemonLog(`schedules failed: ${errMsg(e)}`);
					});
					this.lanes.reclaimExpired();
				},
			]);
		}
		for (const [k, ms, fn, runNow] of baseJobs) add(k, ms, fn, runNow);
		if (!this.fixedMachine) {
			this.refreshMachine();
			this.timers.push(
				setInterval(() => this.refreshMachine(), INTERVALS.refreshMachineMs),
			);
		}
	}

	get machine() {
		return this.registry.machine;
	}
	get machineId() {
		return this.store.machineId();
	}

	private refreshMachine() {
		void tailscaleName().then((name) => {
			if (name && !this.stopped) this.registry.setMachine(name);
		});
	}

	stop() {
		if (this.stopped) return;
		this.stopped = true;
		for (const agent of this.registry.live()) this.history.remember(agent);
		this.registry.onSessionClosed = undefined;
		for (const t of this.timers) clearInterval(t);
		this.timers = [];
		this.registry.closed = true;
		this.registry.clearHeld();
		this.waiters.close();
		this.transcripts.close();
		this.launches.stopFollowing();
		for (const s of [
			this.jobs,
			this.lag,
			this.watchers,
			this.workflows,
			this.serverPrompts,
			this.presence,
			this.approvals,
			this.push,
			this.turns,
			this.queue,
			this.hitl,
		])
			s?.stop();
		void this.terminals.stop();
	}

	attach(caller: Caller) {
		this.sessions.add(caller);
		this.touch();
		caller.closed.addEventListener(
			"abort",
			() => {
				const role = this.sessions.role(caller);
				const id = agentIdOf(caller.principal);
				const parent = id ? this.registry.get(id)?.meta.subagentOf : undefined;
				this.sessions.remove(caller);
				this.touch();
				this.registry.detach(caller, role);
				if (role === "wake" && id && !this.registry.closed)
					void this.subagents.refresh(id);
				if (parent && !this.registry.closed)
					void this.subagents.refresh(parent);
			},
			{ once: true },
		);
	}

	touch() {
		this.lastActivity = Date.now();
	}
	idleTooLong(now = Date.now()) {
		return (
			this.sessions.size === 0 && now - this.lastActivity > LIMITS.idleExitMs
		);
	}
	authorize(principal: Principal, op: Op, target?: string) {
		authorize(principal, op, target);
	}
	setRole(caller: Caller, role: Registration["role"]) {
		this.sessions.setRole(caller, role);
	}

	checkClaim(caller: Caller, reg: Registration) {
		if (
			reg.harness === "qwen" &&
			reg.role === "mcp" &&
			(reg.meta?.acp === "1" ||
				this.registry.get(
					this.registry.agentId(reg.harness, reg.sessionId, reg.pid),
				)?.meta.acp === "1")
		)
			fail("forbidden", "Qwen MCP requires a scoped tool connection.");
		this.registry.checkClaim(caller, reg);
	}

	borrowAgent(caller: Caller, reg: Registration) {
		const id = this.registry.agentId(reg.harness, reg.sessionId, reg.pid);
		if (isLocalSubagentId(id))
			fail("forbidden", "subagent identity must be proved by its extension");
		const agent =
			this.registry.get(id) ??
			this.registry.upsert({
				harness: reg.harness,
				sessionId: reg.sessionId,
				pid: reg.pid,
				cwd: reg.cwd,
				project: reg.project,
				branch: reg.branch,
				tags: reg.tags ?? [],
				meta: reg.meta ?? {},
				registered: false,
			});
		caller.principal = { kind: "agent", agentId: agent.id };
		this.sessions.bind(caller);
		return agent;
	}

	async registerOmpChild(caller: Caller, reg: Registration): Promise<Agent> {
		const child = reg.subagent;
		if (
			reg.role !== "extension" ||
			reg.harness !== "omp" ||
			!reg.pid ||
			!Number.isSafeInteger(reg.pid) ||
			reg.pid < 2 ||
			!child ||
			typeof child.key !== "string" ||
			!/^[A-Za-z0-9._-]{1,100}$/.test(child.key) ||
			typeof child.file !== "string" ||
			child.file.length > 4096 ||
			!isAbsolute(child.file) ||
			agentIdOf(caller.principal)
		)
			fail("bad_request", "invalid OMP subagent registration");
		const parent = this.registry.get(
			this.registry.agentId("omp", null, reg.pid),
		);
		if (parent && !parent.meta.ompVerifiedKey)
			await this.verifyOmpSession(parent);
		const agent = await this.subagents.ompChild(
			reg.pid,
			child.key,
			child.file,
			child.sessionId,
		);
		if (caller.closed.aborted || !agent || child.sessionId !== agent.sessionId)
			fail("not_found", "no live OMP subagent owns that file");
		if (this.registry.connectedSubagent(agent.id))
			fail("session_claimed", "this OMP subagent already has a connection");
		agent.pid = reg.pid;
		agent.registered = true;
		if (reg.capabilities?.includes("acks")) agent.meta.acks = "1";
		this.registry.registerSubagent(agent);
		caller.principal = { kind: "agent", agentId: agent.id };
		this.sessions.bind(caller, reg.capabilities);
		this.events.emit("agent", { action: "join", agent: toPublic(agent) });
		void this.subagents.refresh(agent.meta.subagentOf!);
		return agent;
	}

	async bindAntigravityChildWake(caller: Caller, reg: Registration) {
		return await bindAntigravityChildWakeRpc(this, caller, reg);
	}
	async bindNativeChild(caller: Caller, reg: Registration) {
		return await bindNativeChildRpc(this, caller, reg);
	}

	registerAgent(caller: Caller, reg: Registration) {
		const id = this.registry.agentId(reg.harness, reg.sessionId, reg.pid);
		if (isLocalSubagentId(id))
			fail("forbidden", "subagent identity must be proved by its extension");
		const protectedMeta = this.checkTakeover(caller, reg);
		const existingBefore = this.registry.get(id);
		const previousReach = existingBefore?.reach;
		const wasGone = existingBefore?.status === "gone";
		if (reg.capabilities?.includes("acks")) protectedMeta.acks = "1";
		const nativeOmp =
			reg.harness === "omp" && !reg.sessionId && reg.meta?.acp !== "1";
		const existingOmp =
			nativeOmp && reg.pid
				? this.registry.get(this.registry.agentId("omp", null, reg.pid))
				: undefined;
		const existingHint = existingOmp && this.ompSessions.get(existingOmp);
		if (nativeOmp) {
			delete protectedMeta.resumeKey;
			delete protectedMeta.ompVerifiedKey;
			if (
				existingOmp &&
				reg.role === "extension" &&
				existingOmp.meta.resumeKey
			) {
				this.history.remember(existingOmp);
				protectedMeta.resumeKey = "";
				protectedMeta.ompVerifiedKey = "";
			}
		} else if (typeof reg.resumeKey === "string" && reg.resumeKey)
			protectedMeta.resumeKey = reg.resumeKey.slice(0, 200);
		const agent = this.registry.upsert({
			harness: reg.harness,
			sessionId: reg.sessionId,
			pid: reg.pid,
			cwd: reg.cwd,
			project: reg.project,
			branch: reg.branch,
			tags: reg.tags ?? [],
			...(reg.name ? { name: reg.name } : {}),
			meta: protectedMeta,
			registered: true,
			model:
				reg.role === "extension" && reg.meta?.acp === "1"
					? reg.model
					: (reg.model ?? undefined),
		});
		if (agent.status === "unknown" && agent.meta.acp !== "1") {
			const driver = driverFor(agent.harness);
			this.jobs.wake(
				`${driver?.liveStatus ? "status" : "scan"}:${agent.harness}`,
			);
			this.jobs.wake(`names:${agent.harness}`);
		}
		if (conversationScope(agent)) this.history.remember(agent);
		const previousId = agentIdOf(caller.principal);
		if (previousId && previousId !== agent.id) {
			const previous = this.registry.get(previousId);
			if (
				previous?.sessionId &&
				previous.pid !== null &&
				previous.pid === agent.pid &&
				previous.harness === agent.harness &&
				driverFor(agent.harness)?.scan?.tracksPid
			) {
				this.registry.retireSession(previous, agent);
			} else {
				this.store.reassign(previousId, agent.id);
				this.waiters.reassign(previousId, agent.id);
				if (previous && this.sessions.forAgent(previous.id).length <= 1) {
					this.registry.delete(previous.id);
					if (agent.meta.nameFrom === "pulsar") {
						agent.name = this.registry.uniqueName(previous.name, agent.id);
						if (previous.meta.nameFrom === "self") agent.meta.nameFrom = "self";
					}
				}
			}
		}
		caller.principal = { kind: "agent", agentId: agent.id };
		this.sessions.bind(
			caller,
			reg.capabilities,
			reg.harness === "antigravity" && reg.meta?.acp !== "1"
				? reg.nativeHostToken
				: undefined,
		);
		agent.reach = this.registry.reachOf(agent);
		this.events.emit("agent", { action: "join", agent: toPublic(agent) });
		const role = reg.role;
		if (nativeOmp && role === "extension")
			this.ompSessions.set(agent, {
				reported: reg.resumeKey ?? "",
				file: reg.sessionFile,
			});
		else if (existingHint) this.ompSessions.set(agent, existingHint);

		const registeredAt = Date.now();
		void (async () => {
			try {
				await this.verifyOmpSession(agent, true);
				await this.deliveries.back(agent);
				if (
					role === "wake" &&
					this.sessions.supports(caller, "wake-children") &&
					!this.registry.closed
				) {
					await this.subagents.refresh(agent.id);
					for (const row of this.subagents.cached(agent.id)) {
						if (this.registry.closed || caller.closed.aborted) return;
						const target = this.subagents.localTarget(row.id);
						if (target && this.store.unreadCount(row.id))
							await this.router.flushQueued(
								target,
								this.deliveries.config.maxAttempts,
								registeredAt,
							);
					}
				}
				if (role === "extension" && conversationScope(agent))
					await this.flushConversation(agent, registeredAt);
				else if (
					(role === "extension" ||
						role === "wake" ||
						(role === "mcp" &&
							(previousReach !== "push" || wasGone) &&
							this.router.canPush(agent))) &&
					!this.registry.closed
				)
					await this.router.flushQueued(
						agent,
						this.deliveries.config.maxAttempts,
						registeredAt,
					);
				else if (!this.registry.closed)
					await this.router.releaseNextTurn(agent);
			} catch (e) {
				daemonLog(`delivery after hello failed: ${(e as Error).message}`);
			}
		})();
		return agent;
	}

	verifyOmpSession(agent: Agent, fresh = false): Promise<void> {
		const hint = this.ompSessions.get(agent);
		if (!hint || !agent.pid) return Promise.resolve();
		const prior = this.ompReads.get(agent);
		if (prior) return prior;
		const pending = activeOmpKey(agent.pid, hint.file, fresh)
			.then(async (key) => {
				if (
					!key ||
					this.registry.closed ||
					this.ompSessions.get(agent) !== hint ||
					this.registry.get(agent.id) !== agent ||
					agent.status === "gone"
				)
					return;
				if (agent.meta.resumeKey !== key) {
					this.history.remember(agent);
					agent.meta.resumeKey = key;
					agent.meta.ompVerifiedKey = key;
					this.history.remember(agent);
					void this.subagents.refresh(agent.id);
					await this.deliveries.back(agent);
					await this.flushConversation(agent);
				}
				if (hint.reported && hint.reported !== key && !this.registry.closed)
					await this.history.repairOmpClaim(hint.reported, agent);
			})
			.finally(() => {
				if (this.ompReads.get(agent) === pending) this.ompReads.delete(agent);
			});
		this.ompReads.set(agent, pending);
		return pending;
	}

	async flushConversation(agent: Agent, beforeMs?: number) {
		if (
			(agent.inbound !== "accept" && agent.inbound !== "replies") ||
			!this.sessions.extensionFor(agent.id)
		)
			return;
		await this.router.releaseHeld(agent, this.deliveries.config.maxAttempts);
		await this.router.flushQueued(
			agent,
			this.deliveries.config.maxAttempts,
			beforeMs,
		);
	}

	private checkTakeover(
		caller: Caller,
		reg: Registration,
	): Record<string, string> {
		const meta = { ...(reg.meta ?? {}) };
		const id = this.registry.agentId(reg.harness, reg.sessionId, reg.pid);
		const existing = this.registry.get(id);
		if (
			!existing ||
			existing.status === "gone" ||
			this.registry.settleDead(existing)
		)
			return meta;
		const claimed = (): never =>
			fail(
				"session_claimed",
				`${id} is live in another process; a client may only speak as its own session`,
			);
		if (existing.pid && reg.pid && existing.pid !== reg.pid) claimed();
		if (reg.role === "extension") {
			const others = this.sessions
				.forAgent(id)
				.filter((c) => c !== caller && this.sessions.role(c) === "extension");
			if (others.length > 0 && !(existing.pid && existing.pid === reg.pid))
				claimed();
			for (const c of others)
				for (const old of this.sessions.retire(id, c))
					old.close?.(
						"replaced by newer extension connections from the same process",
					);
		}
		if ("acpTitle" in meta) {
			if (reg.role === "extension" && meta.acp === "1")
				meta.acpTitle = conversationTitle(meta.acpTitle);
			else delete meta.acpTitle;
		}
		delete meta.socket;
		return meta;
	}

	publicAgent(agent: Agent): PublicAgent {
		return this.registry.view(agent);
	}
	unreadFor(agent: Agent): number {
		return this.store.unreadCount(agent.id, conversationScope(agent));
	}

	registerPluginRpc(
		method: string,
		access: "terminal" | "operator" | "agent" | "any",
		handler: (
			params: Record<string, unknown>,
			ctx: { principal: Principal; signal: AbortSignal; caller?: Caller },
		) => unknown | Promise<unknown>,
	): () => void {
		if (isOp(method) && method !== "pool.list" && method !== "pool.change") {
			throw new Error(`plugin RPC cannot override core method "${method}"`);
		}
		this.pluginRpcs.set(method, { access, handler });
		return () => {
			if (this.pluginRpcs.get(method)?.handler === handler) {
				this.pluginRpcs.delete(method);
			}
		};
	}

	registerPluginMcpTool(
		pluginId: string,
		name: string,
		tool: {
			title: string;
			description: string;
			inputSchema: Readonly<Record<string, unknown>>;
			access?: "agent" | "operator" | "any";
			readOnly?: boolean;
			handler: (
				args: Record<string, unknown>,
				ctx: { principal: Principal; signal: AbortSignal },
			) => unknown | Promise<unknown>;
		},
	): () => void {
		const existing = this.pluginMcpTools.get(name);
		if (existing && existing.pluginId !== pluginId) {
			throw new Error(
				`MCP tool "${name}" is already registered by plugin "${existing.pluginId}"`,
			);
		}
		const entry = {
			pluginId,
			name,
			title: tool.title,
			description: tool.description,
			inputSchema: tool.inputSchema,
			access: tool.access ?? "agent",
			...(tool.readOnly !== undefined ? { readOnly: tool.readOnly } : {}),
			handler: tool.handler,
		};
		this.pluginMcpTools.set(name, entry);
		this.events.emitPlugin("kernel", "mcp_tools_changed", {
			count: this.pluginMcpTools.size,
		});
		return () => {
			if (this.pluginMcpTools.get(name) === entry) {
				this.pluginMcpTools.delete(name);
				this.events.emitPlugin("kernel", "mcp_tools_changed", {
					count: this.pluginMcpTools.size,
				});
			}
		};
	}

	listPluginMcpTools(principal?: Principal) {
		const out = [];
		for (const tool of this.pluginMcpTools.values()) {
			if (principal) {
				try {
					authorizePluginRpc(principal, tool.access);
				} catch {
					continue;
				}
			}
			const { handler: _handler, ...info } = tool;
			out.push(info);
		}
		return out;
	}

	async handle(
		caller: Caller,
		method: string,
		p: Record<string, unknown>,
	): Promise<unknown> {
		if (method === "plugins.mcp_tools") {
			if (caller.principal.kind === "peer") {
				fail("forbidden", "a linked node may not list plugin MCP tools");
			}
			return { tools: this.listPluginMcpTools(caller.principal) };
		}
		if (method === "plugins.mcp_call") {
			const name = String(p.name ?? "");
			const tool = this.pluginMcpTools.get(name);
			if (!tool) fail("not_found", `unknown plugin MCP tool "${name}"`);
			authorizePluginRpc(caller.principal, tool.access);
			const args = isRecord(p.args) ? p.args : {};
			const result = await tool.handler(args, {
				principal: caller.principal,
				signal: caller.closed,
			});
			return { result };
		}
		const pluginRpc = this.pluginRpcs.get(method);
		if (pluginRpc) {
			authorizePluginRpc(caller.principal, pluginRpc.access);
			return await pluginRpc.handler(p, {
				principal: caller.principal,
				signal: caller.closed,
				caller,
			});
		}
		if (!isOp(method) || method === "hello")
			fail("unknown_method", `unknown method ${method}`);
		this.authorize(
			caller.principal,
			method,
			typeof p.agent === "string" ? p.agent : undefined,
		);
		const claudeChild = this.claudeChildHooks.source(caller, method);
		const callerId = agentIdOf(caller.principal);
		if (
			callerId &&
			method !== "acp.tool.bind" &&
			this.sessions.role(caller) === "cli" &&
			!this.claudeChildHooks.hasBinding(caller)
		) {
			const agent = this.registry.get(callerId);
			if (agent?.harness === "qwen" && agent.meta.acp === "1")
				fail("forbidden", "Qwen did not verify this tool's calling session.");
		}
		if (ACP_METHODS.has(method))
			return await handleAcpBindRpc(this, method, caller, p);
		if (HOOK_METHODS.has(method))
			return await handleAntigravityHookRpc(this, method, caller, p);
		if (hasManageMethod(method))
			return await handleManageRpc(this, method, caller, p);
		const handler = RPC_HANDLERS[method];
		if (!handler) fail("unknown_method", `unknown method ${method}`);
		return await handler(this, caller, p, { claudeChild, callerId });
	}

	async releaseHitlSecretFromApp(
		principal: Principal,
		id: string,
		value: string,
	) {
		return await releaseHitlSecretFromApp(this, principal, id, value);
	}

	async removePasskey(
		caller: Caller,
		id: string,
		pid?: number,
	): Promise<boolean> {
		const p = caller.principal;
		authorize(p, "passkeys.remove");
		const key = this.approvals.passkeys.list().find((k) => k.id === id);
		if (!key) fail("not_found", `no passkey ${id} on this machine`);
		const proof = await this.presence.confirm(caller, {
			op: "passkeys.remove",
			text: `remove passkey '${key.label}' (${id.slice(0, 8)})`,
			target: id,
			command: "pulsar passkeys remove",
			...(pid ? { pid } : {}),
		});
		return this.approvals.removePasskey(p, id, proof);
	}

	private remoteStopAddress(id: string): string | undefined {
		const address = splitAddress(id);
		if (!address || address.machineId === this.machineId) return;
		const parent = splitSubagentId(id)?.parentId;
		const owner =
			this.registry.find(id) ?? (parent && this.registry.find(parent));
		return owner && isRemote(owner) ? id : undefined;
	}

	resolveLocalAgentId(agentId: string): string {
		const address = splitAddress(agentId);
		let id = address?.machineId === this.machineId ? address.localId : agentId;
		if (!this.registry.find(id)) {
			const named = this.registry.live().filter((a) => a.name === agentId);
			if (named.length > 1)
				fail(
					"ambiguous",
					`${named.length} agents are named ${agentId}; use the id`,
				);
			if (named[0]) id = named[0].id;
		}
		return id;
	}

	async stopAgent(
		principal: Principal,
		agentId: string,
		assertion?: unknown,
	): Promise<StopResult> {
		const remote = this.remoteStopAddress(agentId);
		if (remote && this.registry.pool)
			return (await this.registry.pool.stopAgent(
				remote,
				principal,
				assertion,
			)) as StopResult;
		const id = this.resolveLocalAgentId(agentId);
		this.authorize(principal, "stop", id);
		const row = isLocalSubagentId(id)
			? await this.subagents.row(id)
			: undefined;
		const child = row ? this.subagents.agentFor(id) : undefined;
		return this.interrupts.stop(
			principal,
			id,
			child?.meta.acpChild === "1" ? child : undefined,
		);
	}

	async stopOptions(principal: Principal, agentId: string): Promise<unknown> {
		const remote = this.remoteStopAddress(agentId);
		if (!remote || !this.registry.pool)
			fail(
				"bad_request",
				"a local agent's Stop uses your passkey session; no options needed",
			);
		return this.registry.pool.stopOptions(remote, principal);
	}

	resolveInspected(ref: string, as: Principal): string | undefined {
		const name = ref.trim();
		if (!name) fail("bad_request", "name an agent to inspect");
		if (name.includes(":") || name === OPERATOR_ID) return name;
		const id = agentIdOf(as);
		const sender = (id && this.registry.get(id)) || this.registry.operator();
		const ambiguous = (list: Agent[], kind: string): never =>
			fail(
				"ambiguous",
				`"${name}" names ${list.length} ${kind}agents: ${list
					.slice(0, 5)
					.map((a) => a.id)
					.join(", ")}. Pass an agent id.`,
			);
		const found = this.registry.resolvePool(name, sender);
		if (found.length > 1) ambiguous(found, "");
		if (found.length === 1) return found[0]!.id;
		const gone = [...this.registry.all(), ...this.registry.remoteAgents()]
			.filter(
				(a) =>
					a.status === "gone" &&
					a.id !== sender.id &&
					this.registry.canDiscover(sender, a) &&
					a.name === name,
			)
			.sort((a, b) => b.lastSeen - a.lastSeen);
		if (gone.length > 1) ambiguous(gone, "recent ");
		if (gone.length === 1) return gone[0]!.id;
		if (!this.registry.sharedActor(sender)) {
			const saved = this.history
				.search(name, [], 10)
				.filter(
					(h) => h.name === name || h.name.toLowerCase() === name.toLowerCase(),
				);
			if (saved.length > 0) return saved[0]!.id;
		}
		return undefined;
	}

	async readTranscript(caller: Caller, p: Record<string, unknown>) {
		const agentId = String(p.agent ?? "");
		const cursor = typeof p.cursor === "string" ? p.cursor : null;
		const followed = this.follows.get(caller) ?? new Set<string>();
		if (p.follow !== true || caller.closed.aborted || followed.has(agentId))
			return this.transcripts.page(agentId, cursor);
		const off = this.transcripts.subscribe(agentId, (events) =>
			caller.emit("transcript", { agent: agentId, events }),
		);
		followed.add(agentId);
		this.follows.set(caller, followed);
		const stop = () => {
			off();
			followed.delete(agentId);
			caller.closed.removeEventListener("abort", stop);
		};
		caller.closed.addEventListener("abort", stop, { once: true });
		try {
			return await this.transcripts.page(agentId, cursor);
		} catch (e) {
			stop();
			throw e;
		}
	}

	tail(caller: Caller) {
		if (this.tails.has(caller) || caller.closed.aborted) return;
		this.tails.add(caller);
		const off = this.events.onAny((event, data) => {
			if (event === "agent") {
				const id = agentIdOf(caller.principal);
				const viewer = id && this.registry.get(id);
				const target = this.registry.get(
					(data as ServiceEvents["agent"]).agent.id,
				);
				if (!viewer || (target && this.registry.canDiscover(viewer, target)))
					caller.emit(event, data);
			}
			if (event !== "message") return;
			const me = agentIdOf(caller.principal);
			const { message } = data as ServiceEvents["message"];
			if (me && me !== OPERATOR_ID) {
				if (message.fromId !== me) {
					if (
						!Object.hasOwn(this.store.replyRefs(message.id) ?? {}, me) &&
						!this.store.receipt(message.id, me)
					)
						return;
					caller.emit(event, {
						message: this.registry.messageFor(
							{ ...message, to: me },
							this.registry.self(caller),
						),
						recipients: [me],
					});
					return;
				}
				const view = this.registry.messageFor(
					message,
					this.registry.self(caller),
				);
				if (view.to !== message.to) {
					caller.emit(event, { message: view, recipients: [view.to] });
					return;
				}
			}
			caller.emit(event, data);
		});
		caller.closed.addEventListener("abort", off, { once: true });
	}
}

const ACP_METHODS = new Set([
	"acp.tool.bind",
	"acp.pi.steer",
	"acp.steer",
	"acp.usage.turn",
	"acp.history",
	"acp.notice",
	"pi.child",
	"acp.children",
	"kimi.send.confirm",
]);
const HOOK_METHODS = new Set([
	"claude.subagent.bind",
	"native.hook.continue",
	"native.hook.collect",
	"claude.turn.observe",
	"claude.subagent.collect",
	"claude.subagent.confirm",
]);

function remoteMcpTokenInput(p: Record<string, unknown>) {
	return {
		name: String(p.name ?? ""),
		...(typeof p.harness === "string" ? { harness: p.harness } : {}),
		...(Array.isArray(p.tags)
			? { tags: p.tags.filter((t): t is string => typeof t === "string") }
			: {}),
		allowManage: p.allowManage === true,
		allowInspectFiles: p.allowInspectFiles === true,
		...(typeof p.webhookUrl === "string" ? { webhookUrl: p.webhookUrl } : {}),
		...(typeof p.webhookSecret === "string"
			? { webhookSecret: p.webhookSecret }
			: {}),
	};
}

const RPC_HANDLERS: Record<string, RpcHandler> = {
	status: (s, _c, _p, { callerId }) => {
		const { registry } = s;
		const me = callerId ? registry.get(callerId) : undefined;
		if (me && registry.sharedActor(me))
			return {
				version: VERSION,
				protocol: PROTOCOL_VERSION,
				agents: registry.live().filter((a) => registry.isShared(a)).length,
			};
		return {
			version: VERSION,
			protocol: PROTOCOL_VERSION,
			pid: process.pid,
			service: s.serviceMode,
			app: s.appStatus(),
			agents: registry.live().length,
			connections: s.sessions.size,
			eventLoop: s.lag.stats(),
			exec: execStats(),
			jobs: s.jobs.stats(),
			...(registry.pool ? { pool: registry.pool.machines() } : {}),
			...(s.pluginApi?.summary ? { plugins: s.pluginApi.summary() } : {}),
			oldHookSessions: s.approvals.oldHookSessions(),
			clientErrors: s.clientErrors.summary(),
		};
	},
	whoami: (s, caller, _p, { claudeChild }) => {
		const me = claudeChild ?? s.registry.self(caller);
		return {
			agent: s.publicAgent(me),
			unread: s.store.unreadCount(me.id, conversationScope(me)),
		};
	},
	list: (s, _c, p, { claudeChild, callerId }) =>
		s.registry.list(
			String(p.selector ?? "*"),
			Boolean(p.includeGone),
			claudeChild ?? (callerId ? s.registry.get(callerId) : undefined),
		),
	send: (s, caller, p, { claudeChild }) => {
		if (p.replyTo != null) fail("bad_request", "use reply to answer a message");
		const hasRoom = ["title", "goal", "kind", "members", "pinned", "wake"].some(
			(k) => p[k] !== undefined,
		);
		const kind =
			p.kind === "room" || p.kind === "swarm" || p.kind === "committee"
				? p.kind
				: undefined;
		return s.mailbox.send(claudeChild ?? s.registry.sender(caller), {
			to: String(p.to ?? ""),
			body: String(p.body ?? ""),
			priority: (p.priority as Priority) ?? "normal",
			replyTo: null,
			expectReply: Boolean(p.expectReply),
			...(isRecord(p.payload)
				? { payload: p.payload as unknown as HitlPayload }
				: {}),
			...(hasRoom
				? {
						room: defined({
							title: optStr(p.title),
							goal: optNullableStr(p.goal),
							kind,
							members: optStrs(p.members),
							pinned: optBool(p.pinned),
							wake: p.wake === true ? true : undefined,
						}),
					}
				: {}),
		});
	},
	reply: (s, caller, p, { claudeChild }) =>
		s.mailbox.reply(
			claudeChild ?? s.registry.sender(caller),
			String(p.messageId ?? ""),
			String(p.body ?? ""),
			(p.priority as Priority) ?? "normal",
		),
	inbox: (s, caller, p, { claudeChild }) => {
		const sender = claudeChild ?? s.registry.sender(caller);
		const raw = typeof p.target === "string" ? p.target.trim() : "";
		if (raw) {
			const addr = parseAddress(raw);
			if (addr.kind !== "room")
				fail("bad_request", `inbox target expects room:<slug>, got "${raw}".`);
			const detail = s.rooms.get(addr.slug, {
				sinceSeq:
					typeof p.sinceSeq === "number" ? Math.trunc(p.sinceSeq) : undefined,
				limit: clampInt(p.limit, 50, 1, 200),
				readerId: sender.id,
				markRead: p.markRead !== false,
			});
			return { ...detail, text: s.rooms.formatRoomOverview(detail) };
		}
		return s.mailbox.inbox(
			sender,
			p.markRead !== false,
			clampInt(p.limit, 20, 1, 100),
		);
	},
	set_identity: async (s, caller, p, { claudeChild }) => {
		const me = claudeChild ?? s.registry.self(caller);
		const changeIdentity = (params: SetIdentityInput) => {
			let next: SetIdentityInput = params;
			if (typeof params.inheritFrom === "string" && params.inheritFrom.trim()) {
				const ref = parseAgentAddr(params.inheritFrom.trim(), "inherit_from");
				const resolvedId = s.resolveInspected(ref, caller.principal);
				if (!resolvedId) fail("not_found", `no agent ${ref}`);
				const src = s.registry.find(resolvedId);
				const saved = !src ? s.store.loadIdentity(resolvedId) : null;
				const srcTags = (src?.tags ?? saved?.tags ?? []).filter(
					(t) => !isAutoTag(t) && !t.startsWith("needs:") && t !== "handed-off",
				);
				const mergedTags = [
					...new Set([...srcTags, ...(optStrs(params.tagsAdd) ?? [])]),
				];
				const explicitActivity =
					typeof params.activity === "string"
						? params.activity
						: typeof params.summary === "string"
							? params.summary
							: (src?.activity ?? saved?.activity ?? undefined);
				if (src && !isRemote(src) && src.id !== me.id)
					s.registry.markHandedOff(src, me.id);
				next = {
					...params,
					...(mergedTags.length ? { tagsAdd: mergedTags } : {}),
					...(explicitActivity !== undefined
						? { activity: explicitActivity }
						: {}),
				};
			}
			const result = s.registry.setIdentity(
				claudeChild ?? s.registry.self(caller),
				next,
			);
			if (claudeChild?.meta.subagentOf)
				void s.subagents.refresh(claudeChild.meta.subagentOf);
			return result;
		};
		if (typeof p.cwd === "string") {
			const exists =
				p.cwd.startsWith("/") &&
				(await access(p.cwd).then(
					() => true,
					() => false,
				));
			if (!exists) {
				const { cwd: _dropped, ...rest } = p;
				return changeIdentity(rest as SetIdentityInput);
			}
			await Promise.race([
				gitInfoAsync(p.cwd, { lane: "user" }),
				new Promise((r) => setTimeout(r, 250).unref?.()),
			]);
		}
		return changeIdentity(p as SetIdentityInput);
	},
	set_status: (s, caller, p) => {
		const me = s.registry.self(caller);
		if (p.status === "busy" || p.status === "idle") {
			s.registry.setStatus(me, p.status);
			s.router.reportStatus(caller, me, p.status);
			s.registry.noteBetweenTurns(me, p.turn === "idle");
		}
		return { ok: true };
	},
	"msg.ack": (s, caller, p, { claudeChild }) =>
		s.deliveries.ack(
			claudeChild ?? s.registry.self(caller),
			String(p.messageId ?? ""),
		),
	"msg.done": async (s, caller, p, { claudeChild }) => {
		const me = claudeChild ?? s.registry.sender(caller);
		const id = String(p.messageId ?? "");
		const result = typeof p.result === "string" ? p.result.trim() : "";
		let unsent: unknown = null;
		let sent: { message: Message; receipts: Receipt[] } | null = null;
		if (result) {
			try {
				sent = await s.mailbox.reply(me, id, result, "normal");
			} catch (e) {
				if (e instanceof RpcError && e.code === "conflict") throw e;
				unsent = e;
			}
		}
		const done = s.deliveries.markDone(
			claudeChild ?? s.registry.self(caller),
			id,
		);
		if (unsent) throw unsent;
		return sent ? { ...done, reply: sent } : done;
	},
	"msg.nack": async (s, caller, p, { claudeChild }) => {
		const me = claudeChild ?? s.registry.self(caller);
		if (p.unconfirmed === true) {
			if (me.meta.acp !== "1" || s.sessions.extensionFor(me.id) !== caller)
				fail(
					"forbidden",
					"Only the managed session bridge can report an unconfirmed handoff.",
				);
			return s.deliveries.unconfirmed(
				me,
				String(p.messageId ?? ""),
				String(p.reason ?? "the provider did not confirm submission").slice(
					0,
					500,
				),
			);
		}
		return await s.deliveries.nack(
			me,
			String(p.messageId ?? ""),
			String(p.reason ?? "no reason given").slice(0, 500),
			p.retry === true,
		);
	},
	harness_name: (s, caller, p) => {
		s.registry.applyHarnessName(
			s.registry.self(caller),
			optStr(p.name) ?? "",
			p.source === "auto" ? "auto" : "user",
		);
		return { ok: true };
	},
	resume_key: async (s, caller, p) => {
		const me = s.registry.self(caller);
		const key = String(p.key ?? "").slice(0, 200);
		if (me.harness === "omp" && !me.sessionId && me.meta.acp !== "1") {
			if (caller !== s.sessions.extensionFor(me.id))
				fail(
					"forbidden",
					"Only the OMP extension can report a session change.",
				);
			const file = optStr(p.file);
			const prior = s.ompSessions.get(me);
			if (prior?.reported !== key || prior?.file !== file) {
				s.history.remember(me);
				delete me.meta.resumeKey;
				delete me.meta.ompVerifiedKey;
				s.ompSessions.set(me, { reported: key, file });
				s.ompReads.delete(me);
			}
			await s.verifyOmpSession(me, true);
			return { ok: true };
		}
		if (key && me.meta.resumeKey !== key) {
			s.history.remember(me);
			me.meta.resumeKey = key;
			if (conversationScope(me)) s.history.remember(me);
			await s.deliveries.back(me);
			if (conversationScope(me)) await s.flushConversation(me);
		}
		return { ok: true };
	},
	nack: (s, caller, p) => {
		s.mailbox.nack(
			s.registry.self(caller),
			String(p.messageId),
			String(p.reason ?? "unknown"),
		);
		return { ok: true };
	},
	ack: (s, caller, p) => {
		s.mailbox.ack(
			s.registry.self(caller),
			String(p.messageId),
			String(p.via ?? "extension"),
		);
		return { ok: true };
	},
	wait: async (s, caller, p, { claudeChild }) => {
		const sender = claudeChild ?? s.registry.sender(caller);
		const parsed = parseWaitTarget(String(p.for ?? "message"));
		if (parsed.kind === "idle")
			await s.subagents.refreshWaitTarget(parsed.target, sender);
		return await s.mailbox.wait(caller, sender, p);
	},
	history: (s, caller, p, { claudeChild }) =>
		s.mailbox.history(claudeChild ?? s.registry.sender(caller), p),
	tail: (s, caller) => {
		s.tail(caller);
		return { ok: true };
	},
	"transcript.read": (s, caller, p) => s.readTranscript(caller, p),
	"agents.inspect": async (s, caller, p) => {
		const rawAgent = String(p.agent ?? "");
		const addr = parseAddress(rawAgent);
		if (addr.kind === "room") {
			const detail = s.rooms.get(addr.slug, {
				limit: clampInt(p.limit, 30, 1, 200),
				readerId:
					caller.principal.kind === "agent"
						? caller.principal.agentId
						: OPERATOR_ID,
				markRead: false,
			});
			return { text: s.rooms.formatRoomOverview(detail), detail };
		}
		if (addr.kind === "lane") {
			const detail = s.lanes.get(addr.slug);
			if (!detail) fail("not_found", `No lane lane:${addr.slug}.`);
			return { text: laneDetailText(detail), detail };
		}
		if (addr.kind !== "agent")
			fail(
				"bad_request",
				`inspect_agent requires agent:<name-or-id> or room:<slug>, got "${rawAgent}".`,
			);
		return await s.inspector.inspect(
			caller.principal,
			addr.target,
			inspectInput(p),
		);
	},
	"approval.request": async (s, caller, p) => {
		if (s.approvals.retryLater()) return { decision: null, retry: true };
		const decision = await s.approvals.request(caller, approvalRequest(p));
		return !decision && s.approvals.retryLater()
			? { decision: null, retry: true }
			: { decision };
	},
	"interaction.ask": async (s, caller, p) => ({
		result: await s.approvals.ask(
			caller,
			interactionRequest(p),
			await acpInteractionChild(s, caller, p.childSessionId),
		),
	}),
	"interaction.local": async (s, caller, p) => ({
		ok: s.approvals.answeredLocally(
			caller,
			String(p.ref ?? ""),
			await acpInteractionChild(s, caller, p.childSessionId),
		),
	}),
	"passkeys.list": (s, c) => ({
		passkeys: s.approvals.listPasskeys(c.principal),
	}),
	"plugins.list": (s) => {
		if (!s.pluginApi) return { plugins: [] };
		return { plugins: s.pluginApi.list() };
	},
	"plugins.enable": async (s, _c, p) => {
		if (!s.pluginApi) fail("unsupported", "plugin host is not active");
		return { plugins: await s.pluginApi.enable(String(p.id ?? "")) };
	},
	"plugins.disable": async (s, _c, p) => {
		if (!s.pluginApi) fail("unsupported", "plugin host is not active");
		return { plugins: await s.pluginApi.disable(String(p.id ?? "")) };
	},
	"plugins.ui": async (s, _c, p) => {
		if (!s.pluginApi) fail("unsupported", "plugin host is not active");
		const target = p.id === null || p.id === "none" ? null : String(p.id ?? "");
		return await s.pluginApi.setRootUi(target);
	},
	"plugins.reload": async (s, _c, p) => {
		if (!s.pluginApi) fail("unsupported", "plugin host is not active");
		const id = typeof p.id === "string" && p.id ? p.id : undefined;
		return { plugins: await s.pluginApi.reload(id) };
	},
	"passkeys.remove": async (s, c, p) => ({
		removed: await s.removePasskey(
			c,
			String(p.id ?? ""),
			Number(p.pid) || undefined,
		),
	}),
	"sensitive.open": async (s, c, p) => {
		if (c.principal.kind !== "terminal")
			fail("forbidden", "Use an operator terminal");
		await s.presence.confirm(c, {
			op: "sensitive.open",
			target: null,
			text: "open a sensitive terminal session",
			command: "pulsar acp --sensitive",
			pid: Number(p.pid) || undefined,
		});
		return { confirmed: true };
	},
	"remote_mcp.list": (s, c) => {
		if (c.principal.kind !== "terminal")
			fail("forbidden", "Use an operator terminal");
		return { tokens: s.remoteMcpTokens.list() };
	},
	"remote_mcp.create": (s, c, p) => {
		if (c.principal.kind !== "terminal")
			fail("forbidden", "Use an operator terminal");
		return s.remoteMcpTokens.create(remoteMcpTokenInput(p));
	},
	"remote_mcp.pair": (s, c, p) => {
		if (c.principal.kind !== "terminal")
			fail("forbidden", "Use an operator terminal");
		return s.remoteMcpOAuth.createPairing(remoteMcpTokenInput(p));
	},
	"remote_mcp.revoke": (s, c, p) => {
		if (c.principal.kind !== "terminal")
			fail("forbidden", "Use an operator terminal");
		const revokedId = s.remoteMcpTokens.revoke(String(p.idOrName ?? ""));
		if (revokedId) s.onRemoteMcpRevoke(revokedId);
		return { revoked: revokedId };
	},
	"presence.word": (s, c, p) =>
		s.presence.word(c, String(p.ticket ?? ""), String(p.word ?? "")),
	stop: (s, c, p) =>
		s.stopAgent(c.principal, parseAgentAddr(String(p.agent ?? ""), "stop")),
	"agent.yolo": async (s, caller, p) => {
		if (caller.principal.kind === "agent")
			fail("forbidden", "agents cannot toggle YOLO auto-approve");
		const id = s.resolveLocalAgentId(
			parseAgentAddr(String(p.agent ?? ""), "agent.yolo"),
		);
		if (p.enabled === undefined) {
			const target = s.registry.get(id);
			if (!target || target.status === "gone")
				fail("not_found", `no agent ${id}`);
			return {
				agentId: target.id,
				yolo: !!(await s.controls.modes(target.id)).yolo,
				approvedPending: 0,
			};
		}
		if (typeof p.enabled !== "boolean")
			fail("bad_request", "enabled must be a boolean");
		return s.controls.setYolo(id, p.enabled, caller.principal);
	},
	lookup: (s, c, p) =>
		s.askPool(
			{
				question: String(p.question ?? ""),
				...defined({ selector: optStr(p.selector) }),
			},
			c.principal,
		),
	wake_result: (s, c, p) => s.router.wakeResult(c, p),
	interrupt_result: (s, c, p) => s.interrupts.answer(s.registry.self(c).id, p),
	control_result: (s, c, p) => {
		const me = s.registry.self(c);
		return c === s.sessions.extensionFor(me.id)
			? s.controls.answer(me.id, p)
			: { ok: false };
	},
	manage_agent: (s, c, p) => s.agentControl.execute(c, p),
};

const str = (v: unknown, max: number): string | null =>
	typeof v === "string" && v.length > 0 ? v.slice(0, max) : null;

function interactionRequest(p: Obj): InteractionRequest {
	const ref = str(p.ref, 64);
	const kind = KINDS.find((k) => k === p.kind);
	const tool = str(p.tool, 200) ?? (kind ? `ui.${kind}` : null);
	const prompt = kind === "permission" ? null : cleanPrompt(p.prompt);
	const input = rec(p.input);
	if (
		!ref ||
		!kind ||
		!tool ||
		(kind !== "permission" && prompt?.kind !== kind)
	)
		fail(
			"bad_request",
			"interaction.ask needs ref, kind, and a prompt of that kind",
		);
	if (JSON.stringify(input).length > 256 * 1024)
		fail("bad_request", "input is too large");
	const timeout = Number(p.timeoutMs);
	return {
		ref,
		kind,
		tool,
		input,
		prompt,
		sessionRules: Array.isArray(p.sessionRules)
			? p.sessionRules.slice(0, 20).map((r) => String(r).slice(0, 300))
			: null,
		timeoutMs: Number.isFinite(timeout) && timeout > 0 ? timeout : null,
	};
}

function approvalRequest(p: Obj): ApprovalRequest {
	const sessionId = str(p.sessionId, 200);
	const tool = str(p.tool, 200);
	const input = p.input;
	if (!sessionId || !tool || !isRecord(input))
		fail(
			"bad_request",
			"approval.request needs sessionId, tool and an input object",
		);
	const hs = Number(p.hookTimeoutS);
	const em = Number(p.elapsedMs);
	return {
		sessionId,
		promptId: str(p.promptId, 200),
		tool,
		input,
		suggestions: Array.isArray(p.suggestions) ? p.suggestions.slice(0, 20) : [],
		cwd: str(p.cwd, 4096),
		transcriptPath: str(p.transcriptPath, 4096),
		hookTimeoutS: Number.isInteger(hs) && hs > 0 ? hs : null,
		...(Number.isFinite(em) && em > 0 ? { elapsedMs: em } : {}),
	};
}
