import { access, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import {
	agentAddr,
	parseAddress,
	parseWaitTarget,
	stripAgentPrefix,
} from "../address.ts";
import { ClientErrors } from "../diagnostics/client-errors.ts";
import {
	type LocalDiagnosticsDeps,
	LocalDiagnosticsRunner,
} from "../diagnostics/local.ts";
import { diagnosticsList, machineDiagnostics } from "../diagnostics/pool.ts";
import { execStats } from "../exec.ts";
import { PoolAdmin, type PoolVerb } from "../federation/admin.ts";
import { PoolMembers } from "../federation/members.ts";
import { type TailnetStatus, TailscaleTailnet } from "../federation/tailnet.ts";
import { laneDetailText } from "../format.ts";
import { gitInfoAsync } from "../git.ts";
import { runGit, worktreeRoot } from "../git-write.ts";
import {
	conversationTitle,
	sessionNotice,
} from "../harnesses/acp-session-info.ts";
import { codexThreadIdentity } from "../harnesses/codex-child-ident.ts";
import { DRIVERS, driverFor } from "../harnesses/index.ts";
import { KIMI_CHILD, KIMI_SESSION } from "../harnesses/kimi-state.ts";
import { opencodeSessionIdentity } from "../harnesses/opencode-ident.ts";
import { activeOmpKey } from "../harnesses/pi-sessions.ts";
import type { LocalAnswerCheck, PromptRef } from "../harnesses/types.ts";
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
	HitlAnswer,
	HitlPayload,
	HitlRequestInfo,
	HitlStatus,
	IntegrationsStatus,
	LaneCreateParams,
	LaneTaskInput,
	MachineDiagnostics,
	RoomDetail,
	RoomKind,
	RoomMessageInfo,
	RoomRole,
	RoomSummary,
	ScheduleCreateParams,
	ScheduleUpdateParams,
	SendDone,
	StopResult,
	TerminalAttachInfo,
	TerminalOpenParams,
	TerminalSessionInfo,
	UsagePeriod,
	UsageReport,
	WorkflowInfo,
	WorkflowRunInfo,
} from "../http/wire.ts";
import { daemonLog } from "../log.ts";
import {
	cleanMachineName,
	hostMachineName,
	tailscaleName,
} from "../machine.ts";
import { stateDir } from "../paths.ts";
import { nativeProvider, type PresenceProvider } from "../presence/native.ts";
import { processStart } from "../processes.ts";
import { RpcError } from "../rpc.ts";
import type { Store } from "../store.ts";
import { isAutoTag } from "../tags.ts";
import { paneOf, sessionOfPane, type TmuxOptions } from "../tmux.ts";
import type { ResolvedTranscript } from "../transcripts/tailer.ts";
import {
	type Agent,
	type AgentStatus,
	type AppStatus,
	type Message,
	PROTOCOL_VERSION,
	type Priority,
	type PublicAgent,
	type Receipt,
	type Registration,
} from "../types.ts";
import { usesInlineImagePrompt } from "../upload-images.ts";
import { storeAcpTurnUsage } from "../usage/acp-turn.ts";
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
import { authorize, isOp, type Op } from "./authorize.ts";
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
import {
	getForgesStatus,
	listForgeIssues,
	saveForgesConfig,
} from "./forges.ts";
import { GitOps } from "./git.ts";
import { type CommandRuleInput, GuardrailsService } from "./guardrails.ts";
import { HitlService } from "./hitl.ts";
import { Inspector, inspectInput } from "./inspector.ts";
import { cleanPrompt, KINDS } from "./interactions.ts";
import { Interest } from "./interest.ts";
import { Interrupts } from "./interrupts.ts";
import { IssueOps } from "./issues.ts";
import { Jobs, LagMonitor } from "./jobs.ts";
import { LanesService } from "./lanes.ts";
import { type LaunchDeps, Launches } from "./launch.ts";
import { INTERVALS, LIMITS } from "./limits.ts";
import { getLlmStatus, saveLlmConfig, suggestGitText } from "./llm.ts";
import { Lookup } from "./lookup.ts";
import { Mailbox } from "./mailbox.ts";
import { BACKFILL_MS, MessageSearch } from "./message-search.ts";
import { OutgoingPreviews } from "./outgoing-previews.ts";
import { SqlitePasskeyStore } from "./passkey-store.ts";
import { Passkeys } from "./passkeys.ts";
import { PiChildren } from "./pi-children.ts";
import {
	isLocalSubagentId,
	isRemote,
	type PoolView,
	SUB_MARK,
	splitAddress,
	splitSubagentId,
} from "./pool.ts";
import { PrReviewOps } from "./pr-review.ts";
import { Presence } from "./presence.ts";
import { Push, type PushOptions } from "./push.ts";
import { clean as cleanCopy, clip as clipCopy } from "./push-copy.ts";
import { Queue } from "./queue.ts";
import { Registry } from "./registry.ts";
import { RoomService } from "./rooms.ts";
import { Router } from "./router.ts";
import { SchedulesService } from "./schedules.ts";
import { ServerInteractions } from "./server-interactions.ts";
import {
	archiveAddress,
	conversationScope,
	SessionHistory,
} from "./session-history.ts";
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
import { clampInt, toPublic } from "./util.ts";
import { Views } from "./views.ts";
import { Waiters } from "./waiters.ts";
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
	ACTING_OPS,
	type ActingOp,
	ALL_OPS,
	authorize,
	authorizeForwarded,
	FED_OPS,
	HTTP_OPS,
	type Op,
} from "./authorize.ts";
export type { Caller, Principal } from "./caller.ts";
export type { RelyingParty } from "./passkeys.ts";

export interface ServiceOptions {
	store: Store;
	/** Run the harness scanners (off in most tests). */
	scan?: boolean;
	/**
	 * Message search: off (no index; the stored copy is deleted on start),
	 * a forced engine (tests), the backfill interval.
	 */
	search?: { off?: boolean; engine?: "fts5" | "memory"; backfillMs?: number };
	/** Owned by launchd/systemd: the `shutdown` RPC is refused. */
	serviceMode?: boolean;
	/** Whether the daemon serves the app, for `status` (doctor). */
	appStatus?: () => AppStatus;
	/** A fixed machine name; otherwise detected (Tailscale, else the host name). */
	machine?: string;
	/** Called after a successful `shutdown` reply; exits the process by default. */
	onShutdown?: () => void;
	/** Where an agent's transcript is; the harness driver's by default (tests use fixtures). */
	transcripts?: {
		pollMs?: number;
		resolveMs?: number;
		resolve?: (agent: Agent) => ResolvedTranscript | null;
		/** Why an agent has no transcript (default: its driver's answer). */
		missing?: (agent: Agent) => TranscriptMissing;
	};
	/** Attachments: the folder they are saved in (tests use a temp folder). */
	attachments?: { dir?: () => string };
	/** Where `agents.inspect` writes files (default `<state>/inspect`). */
	inspectDir?: () => string;
	/** Modes and slash commands: tmux, harness APIs and config folders (tests pass fakes). */
	controls?: { ports?: Partial<ControlPorts>; catalog?: Partial<CatalogPorts> };
	/** Issue detection: ask gh which issue an agent's PR closes (default: `scan`). */
	issues?: { prLookup?: boolean };
	/** Worktree changes: poll and debounce timers (tests shorten them). */
	changes?: { pollMs?: number; debounceMs?: number };
	/** Token usage: session folders and how often to read them (tests use fixtures). */
	usage?: UsageOptions & { intervalMs?: number; scan?: boolean };
	/** Web Push: where the VAPID keys live (the state folder by default) and how to send (tests). */
	push?: { keyFile?: string; send?: PushOptions["send"] };
	/** Finish and fail notifications (tests shorten the grace). */
	turns?: { graceMs?: number };
	/** Pool membership: where to write the display copy (`pool.json`). */
	pool?: { mirror?: string };
	/** Launches: a private tmux server, shell and harness command (tests). */
	launch?: Partial<
		Pick<LaunchDeps, "tmux" | "shell" | "command" | "timing" | "send">
	>;
	/**
	 * Presence checks: the OS prompt (this platform's by default; tests pass
	 * a fake or null) and how long the person has to answer.
	 */
	presence?: {
		native?: PresenceProvider | null;
		timeoutMs?: number;
		/** The last-resort terminal word (tests fake its terminal). */
		terminal?: EnrollGate | null;
	};
	/** Approvals: the daemon's timeout and the local-answer probe (tests override). */
	approvals?: {
		timeoutMs?: number;
		pollMs?: number;
		probe?: (agent: Agent, prompt: PromptRef) => LocalAnswerCheck | null;
		/** The interactive-tool adapter for an agent (the driver's by default). */
		adapter?: (agent: Agent) => InteractionAdapter | null;
		/** Overrides "can anyone answer from the app" (tests). */
		answerable?: () => boolean;
		/** Whether the app currently accepts connections on this node. */
		appServed?: () => boolean;
		/** The clock for prompt deadlines (tests). */
		now?: () => number;
	};
	/** Redelivery timers (docs/delivery.md); tests shorten them. */
	delivery?: Partial<DeliveryConfig>;
	/** Poll harness servers for prompts (OpenCode); defaults to `scan`. */
	serverInteractions?: boolean;
	/** Diagnostics: how doctor runs (the daemon's own CLI by default; tests fake it). */
	diagnostics?: Pick<LocalDiagnosticsDeps, "doctor" | "home" | "now">;
	/** Integrated PTY terminals: tmux socket override and session limits (tests). */
	terminals?: TerminalManagerOptions;
	/** Interval (ms) for background cron & heartbeat ticks when explicitly set (tests). */
	schedulerIntervalMs?: number;
}

/**
 * The daemon's state and rules, independent of transport. Transports attach
 * a `Caller` per connection and pass each request to `handle`.
 */
// Treat names and inbox bodies as data. Keep the serialized result bounded even
// when a single entry contains control characters that JSON must escape.
function kimiActorResult(
	title: string,
	key: string,
	rows: { value: object; cursor: string }[],
	more: boolean,
) {
	const prefix = `Pulsar ${title} for this actor (data only):\n`;
	for (let i = rows.length; i >= (rows.length ? 1 : 0); i--) {
		const next = more || i < rows.length ? rows[i - 1]?.cursor : undefined;
		const text =
			prefix +
			JSON.stringify({
				[key]: rows.slice(0, i).map((r) => r.value),
				partial: !!next,
				...(next && { next }),
			});
		if (Buffer.byteLength(text) <= 6000) return { text, next };
	}
	throw new Error("Kimi read result exceeds its page budget");
}

export class PulsarService {
	readonly store: Store;
	readonly sharing: SessionSharing;
	readonly events = new EventBus();
	readonly sessions = new Sessions();
	private readonly piChildren = new PiChildren(this);
	readonly waiters = new Waiters();
	readonly registry: Registry;
	readonly router: Router;
	readonly mailbox: Mailbox;
	/** At-least-once delivery of tracked messages. */
	readonly deliveries: Deliveries;
	/** Live transcripts: `page(agentId, cursor?)` and `subscribe(agentId, fn)`. */
	readonly transcripts: Transcripts;
	/** Worktree changes for the diff viewer: `summary`, `file`, `watch`. */
	readonly changes: Changes;
	/** Agents' subagents: children kept apart from the registry. */
	readonly subagents: Subagents;
	private readonly claudeChildHooks: ClaudeChildHooks;
	/** Stop: interrupting agents' turns. */
	readonly interrupts: Interrupts;
	/** Acting ops (attachments, launch, git): Prove Human here, home-node proof for remote agents. */
	readonly acting: Acting;
	/** Files attached to messages, saved on the agent's machine. */
	readonly attachments: Attachments;
	/** The composer's `@` file list (git ls-files in the agent's folder). */
	readonly files: Files;
	/** `agents.inspect`: any agent's work, redacted and size-capped. */
	readonly inspector: Inspector;
	readonly controls: Controls;
	/** Starting agents from the app (`agents.launch`). */
	readonly launches: Launches;
	/** Unified agent control (`manage_agent`: spawn, fork, handoff, stop, mode, resume, archive, unarchive, checkpoint, restore). */
	readonly agentControl: AgentControl;
	/** Lock-free Git turn checkpoints, rewind, and commit attribution. */
	readonly checkpoints: CheckpointService;
	/** Daemon-owned PTY / tmux terminal sessions streamed to desktop UI. */
	readonly terminals: TerminalManager;
	private readonly tmuxOpts: TmuxOptions | undefined;
	/** Git actions on agents' worktrees: status, PR, and the git.* acting ops. */
	readonly git: GitOps;
	readonly issues: IssueOps;
	readonly prReview: PrReviewOps;
	/** The queue strip: messages not yet in an agent's conversation (withdraw, send now, edit). */
	readonly queue: Queue;
	/** This node's passkeys (approvals and passkey sessions share them). */
	readonly passkeys: Passkeys;
	/** Passkey sessions: what the app shows to act as the user. */
	readonly userSessions: UserSessions;

	/** Persistent multi-agent bus rooms, Swarm Boards, committees, and advisors. */
	readonly rooms: RoomService;
	/** SQLite-backed task lanes (`lane:<slug>`). */
	readonly lanes: LanesService;
	/** Durable workflows in `<stateDir()>/workflows/`. */
	readonly workflows: WorkflowsService;
	/** Cron schedules & session heartbeats (`schedule:<id>`). */
	readonly schedules: SchedulesService;
	/** Universal structured HITL cards & ephemeral 0600 secret files. */
	readonly hitl: HitlService;
	/** User command deny/confirm/allow guardrails. */
	readonly guardrails: GuardrailsService;
	/** Ask without waking anyone: `ask.local({question, selector?})`. */
	readonly ask: Lookup;
	/** Token usage read from harness session files, and its API estimate. */
	readonly usage: Usage;
	private readonly history: SessionHistory;
	private readonly ompSessions = new WeakMap<
		Agent,
		{ reported: string; file?: string }
	>();
	private readonly ompReads = new WeakMap<Agent, Promise<void>>();
	readonly hosted = new HostedCatalog();
	/** This machine's `pulsar doctor` report for the app (src/diagnostics/). */
	readonly diagnostics: { local: LocalDiagnosticsRunner };
	/** App load errors the app reported (`POST /client-errors`; doctor shows them). */
	readonly clientErrors = new ClientErrors();
	private readonly usageOpts: ServiceOptions["usage"];
	/** Full-text search over transcripts (`GET /search/messages`). */
	readonly messages: MessageSearch;
	/** Pool views and user sends for the app (HTTP transport). */
	readonly app: AppApi;
	/** Permission prompts from harness hooks, decided with a passkey; first answer wins. */
	readonly approvals: Approvals;
	/** Web Push to the app for new approvals (subscriptions on this node). */
	readonly push: Push;
	/** Agents the operator recently started, messaged or opened (notifications go to these). */
	readonly interest: Interest;
	/** Finished and failed turns (`agent:turn`, `notify`). */
	readonly turns: Turns;
	readonly catchUp: CatchUp;
	/** Who may be in the pool (by Tailscale node id), held here. */
	readonly poolMembers: PoolMembers;
	/** `pulsar mesh allow|deny|forget|owner`: resolve, confirm at the terminal, audit, announce. */
	readonly poolAdmin: PoolAdmin;
	readonly presence: Presence;
	/** How `pulsar mesh` resolves node names: federation's tailnet once it runs. */
	poolStatus: () => Promise<TailnetStatus | null> = async () =>
		new TailscaleTailnet(7337).status();
	/** Federation drops a peer whose binding `pulsar mesh forget` removed. */
	onPoolForget: (machineId: string) => void = () => {};
	/** Set by federation: the pool's members or owner changed. */
	onPoolChange: () => void = () => {};
	readonly serviceMode: boolean;
	private readonly appStatus: () => AppStatus;
	private readonly scan: boolean;
	private readonly searchBackfillMs: number;
	private readonly schedulerIntervalMs?: number;
	/** Relays prompts kept on harness servers (OpenCode); null when off. */
	private readonly serverPrompts: ServerInteractions | null;
	private readonly onShutdown: () => void;
	private timers: NodeJS.Timeout[] = [];
	/** Background jobs: single-flight, backing off when the machine is slow. */
	readonly jobs = new Jobs();
	/** Event-loop lag, with the jobs running when it stalls. */
	readonly lag = new LagMonitor(() => this.jobs.running());
	private lastActivity = Date.now();
	private tails = new WeakSet<Caller>();
	/** Agents each caller follows with `transcript.read {follow}` (one subscription each). */
	private follows = new WeakMap<Caller, Set<string>>();
	private readonly fixedMachine: boolean;
	private stopped = false;

	constructor(opts: ServiceOptions) {
		this.store = opts.store;
		this.checkpoints = new CheckpointService(this.store);
		this.sharing = new SessionSharing(this.store);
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
			store: this.store,
			registry: this.registry,
			sessions: this.sessions,
			waiters: this.waiters,
			resolveSubagent: (id) => this.subagents.resolveLocalTarget(id),
		});
		this.subagents.onNativeHookIdle = (child) => {
			void this.router.releaseNextTurn(child);
		};
		this.mailbox = new Mailbox({
			store: this.store,
			registry: this.registry,
			router: this.router,
			waiters: this.waiters,
			events: this.events,
			resolveSubagent: (id) => this.subagents.resolveLocalTarget(id),
		});
		this.guardrails = new GuardrailsService({
			store: this.store,
			onEvent: (ev) => this.events.emit("guardrails", ev),
		});
		this.hitl = new HitlService({
			store: this.store,
			onEvent: (ev) => this.events.emit("hitl", ev),
		});
		this.mailbox.hitl = this.hitl;
		this.rooms = new RoomService({
			store: this.store,
			registry: this.registry,
			router: this.router,
			waiters: this.waiters,
			events: this.events,
			resolveSubagent: (id) => this.subagents.resolveLocalTarget(id),
		});
		this.mailbox.rooms = this.rooms;
		this.lanes = new LanesService({
			store: this.store,
			onEvent: (ev) => {
				this.events.emit("lane", ev);
				this.waiters.takeLane(ev.slug, ev.action, ev.taskId);
			},
			onRoomNotice: (roomSlug, body) => {
				void this.rooms
					.post(this.registry.operator(), roomSlug, {
						body,
						priority: "fyi",
					})
					.catch(() => {});
			},
		});
		this.mailbox.lanes = this.lanes;
		this.workflows = new WorkflowsService({ store: this.store });
		this.schedules = new SchedulesService({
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
					const { requeued, failed } = this.store.reclaimExpiredLaneTasks(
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
					) {
						return { status: "skipped", detail: "target agent busy" };
					}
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
		this.deliveries = new Deliveries({
			store: this.store,
			registry: this.registry,
			router: this.router,
			waiters: this.waiters,
			events: this.events,
			...(opts.delivery ? { config: opts.delivery } : {}),
		});
		this.router.onHandoff = (m, agent, r) =>
			this.deliveries.handedOff(m, agent, r);
		this.router.onTerminalReceipt = (receipt) => {
			this.store.setDelivery(receipt.messageId, receipt.agentId, {
				dueAt: null,
			});
			this.deliveries.settle(receipt.messageId, receipt);
		};
		this.mailbox.onRead = (agent, messages) =>
			this.deliveries.readFromInbox(agent, messages);
		this.registry.onGone = (agent) => {
			this.waiters.resolveChildrenGone(agent.id);
			this.subagents.parentGone(agent);
			this.deliveries.gone(agent);
		};
		this.registry.onBack = (agent) => {
			void this.deliveries
				.back(agent)
				.then(async () => {
					if (this.registry.closed) return;
					if (this.router.canPush(agent))
						await this.router.flushQueued(
							agent,
							this.deliveries.config.maxAttempts,
						);
					else await this.router.releaseNextTurn(agent);
				})
				.catch((error) => {
					if (!this.registry.closed)
						daemonLog(`delivery after discovery failed: ${error}`);
				});
		};
		this.passkeys = new Passkeys(new SqlitePasskeyStore(this.store));
		this.approvals = new Approvals({
			store: this.store,
			registry: this.registry,
			events: this.events,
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
						children: (harness) => this.subagents.serverPromptChildren(harness),
					})
				: null;
		this.userSessions = new UserSessions({
			store: this.store,
			passkeys: this.passkeys,
		});

		this.interrupts = new Interrupts({
			registry: this.registry,
			sessions: this.sessions,
			store: this.store,
		});
		const commandChild = (id: string) =>
			this.subagents.resolveCommandTarget(id);
		this.acting = new Acting({
			registry: this.registry,
			store: this.store,
			passkeys: this.passkeys,
			machineId: () => this.machineId,
			machine: () => this.machine,
			relay: () => this.registry.pool,
			commandChild: async (id) => !!(await commandChild(id)),
			attachmentChild: async (id) =>
				!!(await this.subagents.resolveLocalTarget(id)),
		});
		this.git = new GitOps({
			registry: this.registry,
			acting: this.acting,
			pool: () => this.registry.pool,
			onCommit: (agent, sha, message) =>
				this.checkpoints.recordExplicitCommit(agent, sha, message),
		});
		this.prReview = new PrReviewOps({
			registry: this.registry,
			acting: this.acting,
			pool: () => this.registry.pool,
		});
		this.queue = new Queue({
			resolveChild: async (id, as) =>
				this.subagents.deliveryTarget(await this.subagents.get(id, as)),
			store: this.store,
			registry: this.registry,
			router: this.router,
			deliveries: this.deliveries,
			events: this.events,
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
			store: this.store,
			events: this.events,
			registry: this.registry,
			keyFile: opts.push?.keyFile ?? (() => join(stateDir(), "vapid.json")),
			...(opts.push?.send ? { send: opts.push.send } : {}),
		});
		const history = new SessionHistory(this.store, this.registry.machine);
		this.history = history;
		this.registry.onSessionClosed = (agent) => history.remember(agent);
		const sharing = this.sharing;
		this.registry.sharedVersion = () => sharing.version;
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
				version: () => this.subagents.version + sharing.version,
			}),
			machine: () => ({ id: this.machineId, name: this.machine }),
			subagents: this.subagents,
			forwardedAttachments: (login, parent, child, refs, session) =>
				this.attachments.forwardLines(login, parent, child, refs, session),
		});
		this.acting.onActed = (id) => {
			if (id) this.interest.note(id);
		};
		this.app.onOperatorSend = (ids) => {
			for (const id of ids) this.interest.note(id);
		};
		this.launches = new Launches({
			savedSession: (id) => history.get(id),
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
					throw new RpcError(
						"unsupported",
						"Session sharing requires a configured server",
					);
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
			...opts.launch,
		});
		const hostedWrites = new HostedWrites(this.store, undefined, (provider) =>
			this.hosted.invalidate(provider),
		);
		this.acting.register("hosted.write", ({ user, params }) =>
			hostedWrites.run(user.login, params),
		);
		this.acting.register("agents.launch", ({ user, params }) =>
			this.launches.start(user, params),
		);
		this.registry.onRelease = (agent) => {
			void this.router
				.flushQueued(agent, this.deliveries.config.maxAttempts)
				.then(() => {
					if (!this.registry.closed) return this.router.releaseHeld(agent);
				})
				.catch((error) => {
					if (!this.registry.closed)
						daemonLog(`delivery after accepting messages failed: ${error}`);
				});
		};
		const resolveTranscript = opts.transcripts?.resolve ?? driverTranscript;
		this.issues = new IssueOps({
			registry: this.registry,
			pool: () => this.registry.pool,
			resolve: resolveTranscript,
			prLookup: opts.issues?.prLookup ?? this.scan,
			// Tests read only fixture transcripts, never the real HOME's.
			firstMessage: this.scan || !!opts.transcripts?.resolve,
		});
		this.transcripts = new Transcripts(
			(id) => {
				// A local subagent: a record made from its parent, never registered.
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
		const turnAgent = (id: string) =>
			this.registry.observedSubagent(id) ??
			this.registry.find(id) ??
			this.subagents.transcriptAgent(id) ??
			this.registry.pool?.observedSubagent?.(id);
		this.turns = new Turns({
			onBusy: (agentId) => {
				const agent = this.registry.get(agentId);
				if (agent && !agent.meta.subagentOf) {
					void this.checkpoints.observeBusy(agent).catch(() => {});
				}
			},
			onTurn: (t) => {
				const agent = turnAgent(t.agentId);
				if (agent) {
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
					const rolling = rawSummary
						? clipCopy(cleanCopy(rawSummary), 160)
						: "";
					if (rolling) {
						this.store.setAgentSummary(agent.id, rolling, t.summary?.turnId);
						if (!isRemote(agent) && !agent.meta.subagentOf) {
							this.events.emit("agent", {
								action: "update",
								agent: this.publicAgent(agent),
							});
						}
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
			...(opts.turns?.graceMs !== undefined
				? { graceMs: opts.turns.graceMs }
				: {}),
		});
		this.subagents.onTurnEnded = (child) => this.turns.childEnded(child);
		this.changes = new Changes(
			(id) => {
				// The operator (a presence check from a terminal) has no folder: no_cwd.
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
				// An edit or a command shows in the transcript first: re-read then.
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
				if (!target) return undefined;
				return usesInlineImagePrompt(
					target.meta,
					!!this.sessions.extensionFor(id),
				)
					? "inline"
					: "path";
			},
			rememberImage: (...args) => this.store.saveUploadedImage(...args),
			dir: opts.attachments?.dir ?? (() => join(stateDir(), "attachments")),
			isLocal: (id) => !!this.registry.get(id),
			machineId: () => this.machineId,
		});
		this.acting.register("attachments.upload", this.attachments.handler);
		this.files = new Files(async (id) => {
			const address = splitAddress(id);
			if (address && address.machineId !== this.machineId) return undefined;
			const localId = address?.localId ?? id;
			// Files needs only a workspace. Resolve the exact historical owner
			// through the same read-only bindings as its transcript.
			const owner = isLocalSubagentId(localId)
				? await this.subagents.readRow(localId)
				: (localAgent(localId) ?? (await history.resolve(localId)));
			if (owner?.id === localId)
				return { cwd: owner.cwd && isAbsolute(owner.cwd) ? owner.cwd : null };
		});
		this.acting.register("files.write", async ({ agent, params }) =>
			this.files.write(agent!, fileWriteParams(params)),
		);
		this.acting.register("settings.integrations", async ({ params }) =>
			this.saveIntegrations(params),
		);
		this.acting.register("lanes.manage", async ({ user, params }) =>
			this.manageLanesFromApp(user, params as Record<string, unknown>),
		);
		this.acting.register("schedules.manage", async ({ user, params }) =>
			this.manageSchedulesFromApp(user, params as Record<string, unknown>),
		);
		this.acting.register("workflows.manage", async ({ user, params }) =>
			this.manageWorkflowsFromApp(user, params as Record<string, unknown>),
		);
		this.acting.register("hitl.respond", async ({ user, params }) =>
			this.respondHitlFromApp(user, params as Record<string, unknown>),
		);
		this.acting.register("secrets.release", async ({ params }) => ({
			verified: true,
			id: String((params as { id?: unknown } | null)?.id ?? ""),
		}));
		this.acting.register("settings.guardrails", async ({ params }) => {
			const raw = (params as { rules?: unknown } | null)?.rules;
			const list = Array.isArray(raw) ? (raw as CommandRuleInput[]) : [];
			return { rules: this.guardrails.saveAll(list) };
		});
		this.inspector = new Inspector({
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
					const same =
						agent.cwd === row.cwd ||
						(targetRoot !== null &&
							(await worktreeRoot(agent.cwd).catch(() => null)) === targetRoot);
					if (same) {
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
			dir:
				opts.inspectDir ??
				(() =>
					join(tmpdir(), `pulsar-inspect-${process.getuid?.() ?? "user"}`)),
			remote: {
				inspect: (address, input, as) => {
					const pool = this.registry.pool;
					if (!pool?.inspect)
						throw new RpcError("not_found", `no agent ${address}`);
					return pool.inspect(address, input, as);
				},
				part: (address, token, name, offset, as) => {
					const pool = this.registry.pool;
					if (!pool?.inspectPart)
						throw new RpcError("not_found", `no agent ${address}`);
					return pool.inspectPart(address, token, name, offset, as);
				},
			},
		});
		this.controls = new Controls({
			store: this.store,
			hasAntigravityHook: (agent) => this.registry.hasNativeHook(agent),
			checkGuardrail: (cmd) => this.guardrails.evaluate(cmd),
			invokeSkill: (agent, prompt, user) =>
				this.app.invokeSkill(agent, prompt, user),
			lookup: localAgent,
			commandChild,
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
			checkpoints: this.checkpoints,
			machineName: () => this.machine,
			launchStart: (actor, machine, launchParams) =>
				this.launches.launch(actor, machine, launchParams),
			stopAgent: (principal, id) => this.stopAgent(principal, id),
			controlTimeoutMs: opts.approvals?.timeoutMs,
		});
		this.acting.register("scripts.run", async ({ agent: agentId, params }) => {
			if (!agentId) throw new RpcError("bad_request", "Agent id is required.");
			const agent = localAgent(agentId);
			if (!agent?.cwd)
				throw new RpcError("not_found", "Agent workspace folder is unknown.");
			const scriptId =
				params &&
				typeof params === "object" &&
				typeof (params as { scriptId?: unknown }).scriptId === "string"
					? (params as { scriptId: string }).scriptId
					: "";
			if (!scriptId) throw new RpcError("bad_request", "scriptId is required.");
			const hit = this.guardrails.evaluate(scriptId);
			if (hit?.action === "deny") {
				throw new RpcError(
					"forbidden",
					hit.reason
						? `Blocked by Pulsar guardrail (${hit.pattern}): ${hit.reason}`
						: `Blocked by Pulsar guardrail (${hit.pattern})`,
				);
			}
			return await runRepoScript(agent.cwd, scriptId);
		});
		this.acting.register(
			"agents.fork",
			async ({ user, agent: agentId, params }) => {
				if (!agentId)
					throw new RpcError("bad_request", "Agent id is required.");
				const extra =
					params && typeof params === "object" && !Array.isArray(params)
						? (params as Record<string, unknown>)
						: {};
				return await this.agentControl.execute(
					{
						principal: user,
						closed: new AbortController().signal,
						emit: () => {},
					},
					{ ...extra, action: "fork", target: `agent:${agentId}` },
				);
			},
		);
		this.acting.register(
			"agents.archive",
			async ({ user, agent: agentId, params }) => {
				if (!agentId)
					throw new RpcError("bad_request", "Agent id is required.");
				const unarchive =
					params &&
					typeof params === "object" &&
					(params as { unarchive?: unknown }).unarchive === true;
				return await this.agentControl.execute(
					{
						principal: user,
						closed: new AbortController().signal,
						emit: () => {},
					},
					{
						action: unarchive ? "unarchive" : "archive",
						target: `agent:${agentId}`,
					},
				);
			},
		);
		this.acting.register(
			"checkpoints.create",
			async ({ user, agent: agentId, params }) => {
				if (!agentId)
					throw new RpcError("bad_request", "Agent id is required.");
				const p =
					params && typeof params === "object"
						? (params as { label?: string; turnId?: string; eventId?: string })
						: {};
				return await this.agentControl.execute(
					{
						principal: user,
						closed: new AbortController().signal,
						emit: () => {},
					},
					{
						action: "checkpoint",
						target: `agent:${agentId}`,
						...(p.label ? { label: p.label } : {}),
						...(p.turnId ? { turnId: p.turnId } : {}),
						...(p.eventId ? { eventId: p.eventId } : {}),
					},
				);
			},
		);
		this.acting.register(
			"checkpoints.restore",
			async ({ user, agent: agentId, params }) => {
				if (!agentId)
					throw new RpcError("bad_request", "Agent id is required.");
				const ref =
					params &&
					typeof params === "object" &&
					typeof (params as { ref?: unknown }).ref === "string"
						? (params as { ref: string }).ref
						: "";
				if (!ref)
					throw new RpcError("bad_request", "Checkpoint ref is required.");
				return await this.agentControl.execute(
					{
						principal: user,
						closed: new AbortController().signal,
						emit: () => {},
					},
					{
						action: "restore",
						target: `agent:${agentId}`,
						ref,
					},
				);
			},
		);
		this.usageOpts = opts.usage;
		this.tmuxOpts = opts.launch?.tmux;
		this.terminals = new TerminalManager({
			tmux: opts.launch?.tmux,
			...opts.terminals,
		});
		this.acting.register(
			"terminal.open",
			async ({ user, agent: agentId, params }) => {
				if (!agentId)
					throw new RpcError("bad_request", "Agent id is required.");
				const agent =
					this.registry.get(agentId) ?? (await history.resolve(agentId));
				if (!agent) throw new RpcError("not_found", `no agent ${agentId}`);
				const p =
					params && typeof params === "object"
						? (params as TerminalOpenParams)
						: {};
				return { terminal: await this.terminals.open(user, agent, p) };
			},
		);
		this.usage = new Usage(this.store, opts.usage);
		// New session lines: the app's Usage page and usage lines re-read.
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

	/** Auto-detected repository scripts for an agent's workspace (`GET /agents/:id/scripts`). */
	async agentScripts(id: string, as: Principal) {
		authorize(as, "transcript.read", id);
		const agent = this.registry.find(id) ?? this.history.get(id);
		if (!agent) throw new RpcError("not_found", `no agent ${id}`);
		if (!agent.cwd) return { agentId: agent.id, scripts: [] };
		return {
			agentId: agent.id,
			scripts: await detectRepoScripts(agent.cwd),
		};
	}

	/** Auto-detected `.env*` files for a candidate launch folder (`GET /launch/env-files`). */
	async launchEnvFiles(cwd: string, as: Principal): Promise<string[]> {
		authorize(as, "agents");
		if (!cwd.trim()) return [];
		return await detectEnvFiles(cwd.trim()).catch(() => []);
	}

	/** Recorded turn checkpoints for an agent (`GET /agents/:id/checkpoints`). */
	agentCheckpoints(id: string, as: Principal) {
		authorize(as, "checkpoints.list", id);
		const agent = this.registry.find(id) ?? this.history.get(id);
		if (!agent) throw new RpcError("not_found", `no agent ${id}`);
		return {
			agentId: agent.id,
			items: this.store.listCheckpoints(agent.id, 30),
		};
	}

	/** Attributed commits recorded for an agent (`GET /agents/:id/commits`). */
	agentCommits(id: string, as: Principal) {
		authorize(as, "git.why", id);
		const agent = this.registry.find(id) ?? this.history.get(id);
		if (!agent) throw new RpcError("not_found", `no agent ${id}`);
		return {
			agentId: agent.id,
			items: this.store.listAgentCommits(agent.id, 20),
		};
	}

	/** Commit attribution lookup (`GET /git/why?sha=...` or `pulsar git why <sha>`). */
	async gitWhy(sha: string, repoRoot: string | undefined, as: Principal) {
		authorize(as, "git.why");
		const trimmed = sha.trim();
		if (!trimmed) throw new RpcError("bad_request", "Commit SHA is required.");
		const rawRoot = repoRoot?.trim() || undefined;
		const normalizedRoot = rawRoot
			? await realpath(rawRoot).catch(() => rawRoot)
			: undefined;
		return {
			attribution: this.store.getCommitAttribution(trimmed, normalizedRoot),
		};
	}

	/** Aggregated bus fleet awareness: agents, machine load, overlaps, and harness limits. */
	async fleetStatus(as: Principal) {
		authorize(as, "fleet.status");
		const callerAgent =
			as.kind === "agent" ? this.registry.get(as.agentId) : undefined;
		const visible = this.registry.list("*", false, callerAgent);
		const rows = visible.map((pub) => {
			const liveAgent = this.registry.find(pub.id);
			const row = liveAgent ? this.app.views.row(liveAgent) : null;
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

		const machineMap = new Map<
			string,
			{
				id: string;
				name: string;
				online: boolean;
				totalAgents: number;
				busyAgents: number;
				needsYou: number;
			}
		>();
		machineMap.set(this.machineId, {
			id: this.machineId,
			name: this.machine,
			online: true,
			totalAgents: 0,
			busyAgents: 0,
			needsYou: 0,
		});
		for (const pm of this.registry.pool?.machines() ?? []) {
			machineMap.set(pm.machineId, {
				id: pm.machineId,
				name: pm.name,
				online:
					pm.link === "local" || pm.link === "tailnet" || pm.link === "upgrade",
				totalAgents: 0,
				busyAgents: 0,
				needsYou: 0,
			});
		}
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
		const overlaps = overlapGroups.flat().slice(0, 40);

		let limits = null;
		try {
			limits = this.usage.limitsView(this.machineId);
		} catch {}

		return {
			agents: rows,
			machines,
			overlaps,
			limits,
		};
	}

	private terminalOwner(as: Principal, requireVerified = false): string {
		authorize(as, "terminal.io");
		if (as.kind !== "human")
			throw new RpcError(
				"forbidden",
				"Only the human operator may control interactive terminals.",
			);
		if (requireVerified && !as.verified)
			throw new RpcError(
				"session_required",
				"Terminal input requires Prove Human session.",
			);
		return as.login;
	}

	/** Opens a daemon-owned PTY/tmux terminal attached to an agent pane or workspace shell. */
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
		if (addr && addr.machineId !== this.machineId) {
			return {
				terminal: {
					...res.terminal,
					id: `${addr.machineId}/${res.terminal.id}`,
					agentId: `${addr.machineId}/${res.terminal.agentId}`,
				},
			};
		}
		return res;
	}

	/** Lists open terminal sessions visible to the operator across the pool. */
	async listTerminals(as: Principal): Promise<TerminalSessionInfo[]> {
		const login = this.terminalOwner(as, false);
		return await this.terminals.list(login);
	}

	/** Streams SSE terminal snapshots, live chunks, and exit notices. */
	streamTerminal(
		as: Principal,
		termId: string,
		signal?: AbortSignal,
	): ReadableStream<Uint8Array> {
		const login = this.terminalOwner(as, false);
		return this.terminals.subscribe(termId, login, signal);
	}

	/** Writes keyboard or paste bytes into a terminal session. */
	async writeTerminal(
		as: Principal,
		termId: string,
		data: string,
	): Promise<{ ok: true }> {
		const isRemote = !!splitAddress(termId);
		const login = this.terminalOwner(as, !isRemote);
		await this.terminals.write(termId, login, data);
		return { ok: true };
	}

	/** Resizes a terminal session's PTY/tmux dimensions. */
	async resizeTerminal(
		as: Principal,
		termId: string,
		cols: number,
		rows: number,
	): Promise<{ ok: true }> {
		const isRemote = !!splitAddress(termId);
		const login = this.terminalOwner(as, !isRemote);
		await this.terminals.resize(termId, login, cols, rows);
		return { ok: true };
	}

	/** Closes and cleans up an owned terminal session. */
	async closeTerminal(as: Principal, termId: string): Promise<{ ok: true }> {
		const isRemote = !!splitAddress(termId);
		const login = this.terminalOwner(as, !isRemote);
		await this.terminals.close(termId, login);
		return { ok: true };
	}

	/** Resolves local/remote tmux pane and cwd metadata for `pulsar attach`. */
	async attachInfo(
		rawAgent: string,
		as: Principal,
	): Promise<TerminalAttachInfo> {
		authorize(as, "agent.attach_info");
		const trimmed = rawAgent.trim();
		if (!trimmed)
			throw new RpcError("bad_request", "Agent name or id is required.");
		const addr = parseAddress(trimmed);
		const query =
			addr.kind === "agent" ? addr.target : stripAgentPrefix(trimmed);
		const selfAgent =
			as.kind === "agent" ? this.registry.get(as.agentId) : undefined;
		const sender = selfAgent ?? this.registry.operator();
		const agent =
			this.registry.find(query) ??
			(selfAgent && (selfAgent.id === query || selfAgent.name === query)
				? selfAgent
				: undefined) ??
			this.registry.resolveAgentAddress(query, sender)[0];
		if (!agent)
			throw new RpcError("not_found", `No agent matches "${rawAgent}".`);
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

	async suggestGit(as: Principal, agentId: string, params: GitSuggestParams) {
		authorize(as, "transcript.read", agentId);
		const agent = this.registry.get(agentId) ?? this.registry.find(agentId);
		if (!agent) throw new RpcError("not_found", `no agent ${agentId}`);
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
		if (!params || typeof params !== "object" || Array.isArray(params))
			throw new RpcError("bad_request", "integrations: expected an object");
		const o = params as Record<string, unknown>;
		const llmInput =
			o.llm && typeof o.llm === "object" && !Array.isArray(o.llm)
				? (o.llm as Record<string, unknown>)
				: null;
		const forgesInput =
			o.forges && typeof o.forges === "object" && !Array.isArray(o.forges)
				? (o.forges as Record<string, unknown>)
				: null;
		const [llm, forges] = await Promise.all([
			llmInput
				? saveLlmConfig({
						...(typeof llmInput.baseUrl === "string"
							? { baseUrl: llmInput.baseUrl }
							: {}),
						...(typeof llmInput.model === "string"
							? { model: llmInput.model }
							: {}),
						...(typeof llmInput.apiKey === "string"
							? { apiKey: llmInput.apiKey }
							: {}),
						...(llmInput.clear === true ? { clear: true } : {}),
					})
				: getLlmStatus(),
			forgesInput
				? saveForgesConfig({
						...(forgesInput.linearApiKey === null ||
						typeof forgesInput.linearApiKey === "string"
							? {
									linearApiKey: forgesInput.linearApiKey as string | null,
								}
							: {}),
						...(forgesInput.jiraBaseUrl === null ||
						typeof forgesInput.jiraBaseUrl === "string"
							? { jiraBaseUrl: forgesInput.jiraBaseUrl as string | null }
							: {}),
						...(forgesInput.jiraEmail === null ||
						typeof forgesInput.jiraEmail === "string"
							? { jiraEmail: forgesInput.jiraEmail as string | null }
							: {}),
						...(forgesInput.jiraApiToken === null ||
						typeof forgesInput.jiraApiToken === "string"
							? { jiraApiToken: forgesInput.jiraApiToken as string | null }
							: {}),
					})
				: getForgesStatus(),
		]);
		return { llm, forges };
	}

	private roomSender(as: Principal) {
		if (as.kind === "agent")
			return this.registry.get(as.agentId) ?? this.registry.operator();
		if (as.kind === "human")
			return this.registry.user(as.login, as.node, as.verified, as.name);
		return this.registry.operator();
	}

	/** Lists bus rooms / swarm boards (`GET /rooms`). */
	listRooms(as: Principal, includeArchived = false): { items: RoomSummary[] } {
		authorize(as, "rooms.list");
		return { items: this.rooms.list(includeArchived) };
	}

	/** Fetches a room detail and transcript (`GET /rooms/:slug`). */
	getRoom(
		as: Principal,
		slug: string,
		opts?: { sinceSeq?: number; limit?: number; markRead?: boolean },
	): RoomDetail {
		authorize(as, "rooms.get");
		const reader = this.roomSender(as);
		return this.rooms.get(slug, {
			...opts,
			readerId: reader.id,
		});
	}

	/** Creates or updates a bus room (`POST /rooms`). */
	async createRoom(
		as: Principal,
		params: {
			slug: string;
			title?: string;
			goal?: string | null;
			kind?: RoomKind;
			members?: string[];
		},
	): Promise<{ room: RoomSummary }> {
		authorize(as, "rooms.create");
		return {
			room: await this.rooms.createOrUpdate(this.roomSender(as), params),
		};
	}

	/** Posts a message to a room (`POST /rooms/:slug/messages`). */
	async postRoomMessage(
		as: Principal,
		slug: string,
		params: {
			body: string;
			title?: string;
			goal?: string | null;
			kind?: RoomKind;
			members?: string[];
			priority?: Priority;
			pinned?: boolean;
			replyTo?: string | null;
		},
	): Promise<{
		message: Message;
		roomMessage: RoomMessageInfo;
		receipts: Receipt[];
	}> {
		authorize(as, "rooms.post");
		return await this.rooms.post(this.roomSender(as), slug, params);
	}

	/** Adds a member to a room (`POST /rooms/:slug/members`). */
	async joinRoom(
		as: Principal,
		slug: string,
		member: string,
		role: RoomRole = "member",
	): Promise<{ room: RoomSummary }> {
		authorize(as, "rooms.join");
		return {
			room: await this.rooms.join(this.roomSender(as), slug, member, role),
		};
	}

	/** Removes a member from a room (`DELETE /rooms/:slug/members/:memberId`). */
	leaveRoom(
		as: Principal,
		slug: string,
		memberId: string,
	): { room: RoomSummary } {
		authorize(as, "rooms.leave");
		return { room: this.rooms.leave(slug, memberId) };
	}

	/** Pins or unpins a room brief/message (`POST /rooms/:slug/messages/:msgId/pin`). */
	pinRoomMessage(
		as: Principal,
		slug: string,
		msgId: string,
		pinned: boolean,
	): { roomMessage: RoomMessageInfo } {
		authorize(as, "rooms.pin");
		return { roomMessage: this.rooms.pin(slug, msgId, pinned) };
	}

	/** Archives or restores a room (`POST /rooms/:slug/archive`). */
	archiveRoom(
		as: Principal,
		slug: string,
		archived = true,
	): { room: RoomSummary } {
		authorize(as, "rooms.archive");
		return { room: this.rooms.archive(slug, archived) };
	}

	/** Starts a read-only multi-harness committee debate (`POST /rooms/committee`). */
	async startCommittee(
		as: Principal,
		params: {
			topic: string;
			slug?: string;
			title?: string;
			agentIds?: string[];
		},
	) {
		authorize(as, "rooms.committee");
		return await this.rooms.startCommittee(this.roomSender(as), params);
	}

	/** Starts a read-only second-opinion advisor room (`POST /rooms/advisor`). */
	async startAdvisor(
		as: Principal,
		params: {
			question: string;
			targetAgentId?: string;
			advisorId?: string;
			slug?: string;
			title?: string;
		},
	) {
		authorize(as, "rooms.advisor");
		return await this.rooms.startAdvisor(this.roomSender(as), params);
	}

	/** Every machine in the pool, at once, reports to come (`GET /diagnostics`). */
	diagnosticsList(as: Principal): DiagnosticsReport {
		authorize(as, "diagnostics");
		return diagnosticsList(
			{ id: this.machineId, name: this.machine },
			this.registry.pool?.diagnostics ?? null,
		);
	}

	/**
	 * The pool's machines as Diagnostics lists them (id, name, version,
	 * reachable): the event hub announces `machines` when it changes.
	 */
	machinesKey(): string {
		const list = diagnosticsList(
			{ id: this.machineId, name: this.machine },
			this.registry.pool?.diagnostics ?? null,
		);
		return JSON.stringify(
			list.machines.map((m) => [m.machineId, m.name, m.version, !m.error]),
		);
	}

	/** One machine's doctor report, made by its own daemon (`GET /diagnostics/:machineId`). */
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
		if (!parsed.success)
			throw new RpcError("bad_request", "Invalid hosted task or source");
		const request = {
			provider: parsed.data.provider,
			id: parsed.data.id,
			machineId: parsed.data.machine ?? this.machineId,
		};
		if (request.machineId === this.machineId) return viewHostedDetail(request);
		return (
			this.registry.pool?.hosted?.detail(
				request.provider,
				request.id,
				request.machineId,
				as,
			) ?? unavailableHostedDetail(request, "source-unreachable")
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
		if (!parsed.success)
			throw new RpcError("bad_request", "Invalid hosted page or source");
		const { provider, machine, cursor } = parsed.data;
		if (machine === this.machineId) return readHosted(provider, cursor);
		return (
			this.registry.pool?.hosted?.older?.(parsed.data, as) ?? {
				state: "unavailable",
				detail: "source-unreachable",
			}
		);
	}

	/** The pool's token usage, priced on this node (`GET /usage`). */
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

	/**
	 * Warns (SSE `limit` and Web Push, via the `limit` event) about plan
	 * limits past a threshold: this machine's latest readings, and the
	 * peers' (asked now with `withPeers`, else their last answer).
	 */
	async warnLimits(withPeers: boolean): Promise<void> {
		const pool = withPeers ? (this.registry.pool?.usage ?? null) : null;
		for (const w of await this.usage.limitWarnings(pool))
			this.events.emit("limit", w);
	}

	/** One agent's tokens, cost and context (a remote one's from its home node). */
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
		if (!pool) throw new RpcError("not_found", `no agent ${id}`);
		return this.usage.priceAgent(id, await pool.agentUsage(id, as));
	}

	async localAgentUsage(id: string, as: Principal) {
		authorize(as, "usage");
		if (splitAddress(id)) throw new RpcError("not_found", `no agent ${id}`);
		const child = splitSubagentId(id);
		if (
			child?.parentId.startsWith("kimi:") &&
			KIMI_SESSION.test(child.parentId.slice(5)) &&
			KIMI_CHILD.test(child.key)
		) {
			const row = await this.subagents.readRow(id);
			const agent = row && this.subagents.transcriptAgent(id);
			if (agent?.harness !== "kimi")
				throw new RpcError("not_found", `no agent ${id}`);
			return this.usage.localAgent({ ...agent, sessionId: id.slice(5) });
		}
		const current = this.registry.find(id);
		const agent =
			current?.status === "gone"
				? ((await this.history.resolve(id)) ?? current)
				: (current ?? (await this.history.resolve(id)));
		if (!agent) throw new RpcError("not_found", `no agent ${id}`);
		return this.usage.localAgent(agent);
	}

	/**
	 * Ask across the pool: this machine's agents ranked here (with their
	 * logs), every reachable peer's ranked by its own node (with its logs),
	 * merged by score. Remote matches carry pool addresses. `missing` names
	 * machines that did not answer.
	 */
	async askPool(q: AskRequest, as: Principal): Promise<AskResponse> {
		const excludeId = as.kind === "agent" ? as.agentId : undefined;
		const caller =
			as.kind === "agent" ? this.registry.get(as.agentId) : undefined;
		if (caller && this.registry.sharedActor(caller))
			return withoutTranscriptText(
				await this.ask.local(q, { sharedOnly: true, excludeId }),
			);
		const answer = await this.askPoolAll(q, as, excludeId);
		// What other agents said is their transcript: agents (who read only
		// their own) get the metadata and touched files, not the text.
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
		const views = this.app.views;
		const matches = [...mine.matches];
		let total = mine.total;
		let scanned = mine.scanned;
		for (const { machineId, response } of remote.answers) {
			total += Number(response.total) || 0;
			scanned += Number(response.scanned) || 0;
			for (const m of response.matches) {
				const agent = this.registry.find(`${machineId}/${m.agent.id}`);
				if (!agent) continue;
				matches.push({
					agent: views.row(agent),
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

	/**
	 * Joins the pool: views, selectors, sends and transcripts span every
	 * machine `pool` knows (federation calls this once it starts).
	 */
	attachPool(pool: PoolView | null) {
		this.registry.pool = pool;
		this.subagents.pool = pool;
		this.transcripts.remote = pool?.transcripts ?? null;
		this.changes.remote = pool?.changes ?? null;
		this.attachments.remote = pool?.attachments ?? null;
		this.files.remote = pool?.attachments ?? null;
		this.controls.remote = pool?.controls ?? null;
		this.approvals.remote = pool?.approvals ?? null;
		this.terminals.remote = pool?.terminals ?? null;
		this.events.emit("pool", { machineId: null });
	}

	/** Starts the scanners and background jobs. Call once this daemon owns the socket. */
	start() {
		this.store.recoverNativeHookReceipts();
		this.approvals.expireStale();
		void this.hitl.sweepExpired();
		this.push.start();
		this.turns.start();
		this.queue.start();
		this.lag.start();
		const jobs = this.jobs;
		jobs.every(
			"native-hooks",
			2_000,
			() => this.registry.refreshNativeHooks(),
			{
				runNow: true,
			},
		);
		if (this.scan) {
			// Each harness scanner on its own timer, plus one run now.
			for (const { id, scan } of this.registry.scanners())
				jobs.every(
					`scan:${id}`,
					scan.intervalMs,
					() => this.registry.runScan(id, scan),
					{ runNow: true },
				);
		}
		// Prompts kept on a harness's own server (OpenCode), relayed to the app.
		if (this.serverPrompts)
			for (const d of DRIVERS)
				if (d.serverInteractions) {
					const si = d.serverInteractions;
					jobs.every(`interactions:${d.id}`, si.intervalMs, () =>
						this.serverPrompts?.poll(d.id, si),
					);
				}
		// Busy/idle for harnesses that report none themselves (Codex).
		if (this.scan)
			for (const d of DRIVERS)
				if (d.liveStatus) {
					const ls = d.liveStatus;
					jobs.every(`status:${d.id}`, ls.intervalMs, async () => {
						const live = this.registry
							.all()
							.filter(
								(a) =>
									a.harness === d.id &&
									a.meta.acp !== "1" &&
									a.status !== "gone",
							);
						if (!live.length) return;
						for (const r of await ls.read(live))
							this.registry.applyLiveStatus(r.agent, r.status, r.since);
					});
				}
		// Session names kept by harnesses with no scan (Codex's thread index).
		if (this.scan)
			for (const d of DRIVERS)
				if (d.names) {
					const names = d.names;
					jobs.every(`names:${d.id}`, names.intervalMs, async () => {
						const live = this.registry
							.all()
							.filter(
								(a) =>
									a.harness === d.id &&
									a.meta.acp !== "1" &&
									a.status !== "gone",
							);
						if (!live.length) return;
						for (const r of await names.read(live))
							this.registry.applyHarnessName(r.agent, r.name, r.source);
					});
				}
		jobs.every("sweep", INTERVALS.sweepMs, () => this.registry.sweep());
		if (this.scan)
			jobs.every("refresh:activity", INTERVALS.subagentsMs, () =>
				this.registry.refreshActivity(),
			);
		// Token usage: new lines of the harnesses' session files. Never under
		// a test runner unless a test asks (it would read the real HOME's
		// session folders); PULSAR_USAGE_SCAN=0 turns it off.
		if (
			this.usageOpts?.scan ??
			(this.scan &&
				process.env.NODE_ENV !== "test" &&
				process.env.PULSAR_USAGE_SCAN !== "0")
		) {
			jobs.every(
				"usage",
				this.usageOpts?.intervalMs ?? INTERVALS.usageMs,
				async () => {
					await this.usage.scanner.scan();
					await this.warnLimits(false);
				},
				{ runNow: true },
			);
			// Peers' plan limits, so a limit on any machine warns here too. Only
			// for a node with a push subscription (each ask is a forwarded,
			// audited read); the app's Usage page asks the peers itself.
			jobs.every("limits:pool", INTERVALS.limitsPoolMs, () =>
				this.push.hasSubscriptions() ? this.warnLimits(true) : undefined,
			);
		}
		// Subagents: one cheap check per live agent; lists only what moved.
		jobs.every("subagents", INTERVALS.subagentsMs, async () => {
			if (this.scan) await this.subagents.sweep(this.waiters.childParents());
			else
				for (const parent of this.waiters.childParents())
					await this.subagents.refresh(parent);
		});
		jobs.every("delivery", this.deliveries.config.tickMs, () =>
			this.deliveries.tick(),
		);
		// Branches change under running agents (checkout, a new worktree): re-read git.
		jobs.every("refresh:git", INTERVALS.refreshGitMs, () =>
			this.registry.refreshGit(),
		);
		jobs.every("refresh:prs", INTERVALS.refreshPrsMs, () =>
			this.registry.refreshPrs(),
		);
		jobs.every("refresh:models", INTERVALS.refreshModelsMs, async () => {
			await Promise.all(
				this.registry
					.live()
					.filter((a) => this.ompSessions.has(a))
					.map((a) => this.verifyOmpSession(a)),
			);
			await this.registry.refreshModels();
		});
		// The GitHub issue each agent works on (branch, PR, first message).
		jobs.every("refresh:issues", INTERVALS.refreshPrsMs, () =>
			this.issues.refresh(),
		);
		// Attachments past their week (a scanning daemon: tests' services skip it).
		if (this.scan)
			jobs.every(
				"attachments:gc",
				ATTACHMENTS_GC_MS,
				() => this.attachments.gc(),
				{ runNow: true },
			);
		jobs.every("prune", INTERVALS.pruneMs, () =>
			this.store.prune(Date.now(), LIMITS.messageRetentionMs),
		);
		// Message search: index what live tails missed, from where it stopped.
		if (this.messages.off) this.messages.index.clear();
		else
			jobs.every("search:backfill", this.searchBackfillMs, () =>
				this.messages.backfill(),
			);
		jobs.every("search:prune", INTERVALS.pruneMs, () => this.messages.prune());
		if (this.scan || (this.schedulerIntervalMs ?? 0) > 0) {
			jobs.every(
				"schedules:tick",
				this.schedulerIntervalMs ?? 5000,
				async () => {
					await this.schedules.tick();
					this.lanes.reclaimExpired();
				},
			);
		}
		if (!this.fixedMachine) {
			// The host name serves until Tailscale answers; startup never waits for it.
			this.refreshMachine();
			this.timers.push(
				setInterval(() => this.refreshMachine(), INTERVALS.refreshMachineMs),
			);
		}
	}

	/** This machine's name (agents' `machine` field and tag). */
	get machine(): string {
		return this.registry.machine;
	}

	/** This machine's stable id (stored on first run). */
	get machineId(): string {
		return this.store.machineId();
	}

	/**
	 * Adopts the MagicDNS name when Tailscale answers. A failed or slow probe
	 * changes nothing, so the name never flaps back to the host name.
	 */
	private refreshMachine() {
		void tailscaleName().then((name) => {
			if (name && !this.stopped) this.registry.setMachine(name);
		});
	}

	/** Stops background jobs and drops pending waits. The store stays open. */
	stop() {
		if (this.stopped) return;
		this.stopped = true;
		for (const agent of this.registry.live()) this.history.remember(agent);
		// Socket close callbacks can arrive after the owner closes the store.
		this.registry.onSessionClosed = undefined;
		for (const t of this.timers) clearInterval(t);
		this.timers = [];
		this.jobs.stop();
		this.lag.stop();
		this.registry.closed = true;
		this.registry.clearHeld();
		this.waiters.close();
		this.transcripts.close();
		this.launches.stopFollowing();
		this.serverPrompts?.stop();
		this.presence.stop();
		this.approvals.stop();
		this.push.stop();
		this.turns.stop();
		this.queue.stop();
		this.hitl.stop();
		void this.terminals.stop();
	}

	/** Tracks a new caller until its `closed` signal aborts. */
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

	/** Marks the daemon as in use (a request or a connection change). */
	touch() {
		this.lastActivity = Date.now();
	}

	/** True once nothing has used the daemon for a while; the CLI exits then. */
	idleTooLong(now = Date.now()) {
		return (
			this.sessions.size === 0 && now - this.lastActivity > LIMITS.idleExitMs
		);
	}

	authorize(principal: Principal, op: Op, target?: string) {
		authorize(principal, op, target);
	}

	/** Records how a socket connection serves its agent (said in `hello`). */
	setRole(caller: Caller, role: Registration["role"]) {
		this.sessions.setRole(caller, role);
	}

	/** Refuses a second MCP connection for a session id that is already served. */
	checkClaim(caller: Caller, reg: Registration) {
		if (
			reg.harness === "qwen" &&
			reg.role === "mcp" &&
			(reg.meta?.acp === "1" ||
				this.registry.get(
					this.registry.agentId(reg.harness, reg.sessionId, reg.pid),
				)?.meta.acp === "1")
		)
			throw new RpcError(
				"forbidden",
				"Qwen MCP requires a scoped tool connection.",
			);
		this.registry.checkClaim(caller, reg);
	}

	/**
	 * A CLI run from an agent's shell speaks as that agent but never owns its
	 * presence. The caller becomes that agent's principal.
	 */
	borrowAgent(caller: Caller, reg: Registration) {
		const id = this.registry.agentId(reg.harness, reg.sessionId, reg.pid);
		if (isLocalSubagentId(id))
			throw new RpcError(
				"forbidden",
				"subagent identity must be proved by its extension",
			);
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

	/** An MCP server or extension registers its session; the caller becomes that agent. */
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
			throw new RpcError("bad_request", "invalid OMP subagent registration");
		// A child can connect before its parent’s journal check completes.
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
			throw new RpcError("not_found", "no live OMP subagent owns that file");
		if (this.registry.connectedSubagent(agent.id))
			throw new RpcError(
				"session_claimed",
				"this OMP subagent already has a connection",
			);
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

	/** A relay inheriting a child's credentials owns only that child's target. */
	async bindAntigravityChildWake(
		caller: Caller,
		reg: Registration,
	): Promise<Agent> {
		const rootId = reg.meta?.nativeRootSessionId;
		const birth = reg.meta?.nativeWakeBirth;
		const sessionId = reg.sessionId;
		const pid = reg.pid;
		const refused = () =>
			new RpcError(
				"forbidden",
				"Antigravity did not verify this child wake process.",
			);
		if (
			reg.harness !== "antigravity" ||
			reg.role !== "wake" ||
			!caller.nativeWakeOnly ||
			this.sessions.role(caller) !== "wake" ||
			caller.principal.kind !== "terminal" ||
			!rootId ||
			!sessionId ||
			!pid ||
			rootId === sessionId ||
			typeof birth !== "string" ||
			!birth ||
			birth.length > 100
		)
			throw refused();
		const verify = driverFor("antigravity")?.verifyWakeHost;
		if (!verify) throw refused();
		const parentId = this.registry.agentId("antigravity", rootId, null);
		const parent = this.registry.get(parentId);
		if (
			parent &&
			(parent.pid !== pid ||
				parent.status === "gone" ||
				parent.meta.acp === "1")
		)
			throw refused();
		if (parent) await this.subagents.refresh(parentId);
		const [host, started] = await Promise.all([
			verify(pid, rootId),
			processStart(pid),
		]);
		if (!host || started !== birth || caller.closed.aborted) throw refused();
		if (!parent)
			throw new RpcError(
				"native_wake_parent_pending",
				"Antigravity root is not yet registered.",
			);
		const id = `${parentId}${SUB_MARK}${sessionId}`;
		const child = this.subagents.agentFor(id);
		const root = this.registry.get(parentId);
		if (
			!child ||
			child.sessionId !== sessionId ||
			child.status === "gone" ||
			root?.pid !== pid ||
			root.status === "gone" ||
			root.meta.acp === "1"
		)
			throw refused();
		if (this.sessions.wakeFor(id))
			throw new RpcError(
				"native_wake_bound",
				"The Antigravity child already has a wake connection.",
			);
		// A refresh or an MCP connection may already have made a record for
		// this child. The relay neither claims its inbox nor enables descendants.
		const registered = this.registry.get(id) ?? child;
		this.registry.registerSubagent(registered);
		caller.principal = { kind: "agent", agentId: id };
		this.sessions.bind(caller);
		void this.subagents
			.refresh(parentId)
			.then(async () => {
				if (caller.closed.aborted || this.registry.closed) return;
				const target = this.subagents.localTarget(id);
				if (target)
					await this.router.flushQueued(
						target,
						this.deliveries.config.maxAttempts,
					);
			})
			.catch(() => {});
		return registered;
	}

	/** A native MCP connection speaks as a child after the harness verifies its lineage. */
	async bindNativeChild(
		caller: Caller,
		reg: Registration,
	): Promise<Agent | null> {
		if (
			reg.harness === "antigravity" &&
			reg.meta?.nativeRootSessionId &&
			reg.meta.acp !== "1" &&
			(reg.role === "cli" || reg.role === "mcp")
		) {
			const rootId = reg.meta.nativeRootSessionId;
			const parent = this.registry.get(
				this.registry.agentId(reg.harness, rootId, null),
			);
			if (
				!parent ||
				!reg.sessionId ||
				!reg.pid ||
				parent.pid !== reg.pid ||
				(reg.role === "mcp" &&
					!this.sessions.ownsNativeHost(parent.id, reg.nativeHostToken)) ||
				parent.status === "gone" ||
				!(await driverFor(reg.harness)?.verifyWakeHost?.(reg.pid, rootId))
			)
				throw new RpcError(
					"forbidden",
					"Antigravity did not verify the native root process.",
				);
			await this.subagents.refresh(parent.id);
			const id = `${parent.id}${SUB_MARK}${reg.sessionId}`;
			const target = this.subagents.agentFor(id);
			if (
				!target ||
				target.sessionId !== reg.sessionId ||
				target.status === "gone" ||
				caller.closed.aborted
			)
				throw new RpcError(
					"forbidden",
					"Antigravity did not verify this child conversation.",
				);
			const previous = agentIdOf(caller.principal);
			if (previous && previous !== id)
				throw new RpcError(
					"forbidden",
					"The connection already belongs to a different conversation.",
				);
			if (
				reg.role === "mcp" &&
				this.sessions
					.forAgent(id)
					.some((c) => c !== caller && this.sessions.role(c) === "mcp")
			)
				throw new RpcError(
					"session_claimed",
					"The child already has an MCP connection.",
				);
			const child = this.registry.get(id) ?? target;
			child.status = target.status;
			if (reg.role === "mcp") child.registered = true;
			if (reg.capabilities?.includes("acks")) child.meta.acks = "1";
			child.meta.subagentNative = "1";
			this.registry.registerSubagent(child);
			caller.principal = { kind: "agent", agentId: id };
			this.sessions.bind(caller, reg.capabilities);
			return child;
		}
		if (
			(reg.role !== "mcp" && reg.role !== "cli") ||
			!reg.sessionId ||
			reg.meta?.acp === "1"
		)
			return null;
		const lookup =
			reg.harness === "opencode"
				? opencodeSessionIdentity
				: reg.harness === "codex"
					? codexThreadIdentity
					: null;
		if (!lookup) return null;
		const child = await lookup(reg.sessionId);
		if (!child?.parentId) {
			if (
				reg.role === "cli" ||
				reg.harness !== "codex" ||
				reg.meta?.nativeToolContext !== "1"
			)
				return null;
			if (!child || caller.closed.aborted)
				throw new RpcError(
					"not_found",
					"The invoking Codex thread could not be verified",
				);
			const git = await gitInfoAsync(child.cwd, { lane: "user" });
			if (caller.closed.aborted)
				throw new RpcError("closed", "The Codex MCP connection closed");
			return this.registerAgent(caller, {
				...reg,
				cwd: child.cwd,
				project: git.project,
				branch: git.branch,
			});
		}
		let parentSession = child;
		const lineage = new Set([child.id]);
		while (parentSession.parentId) {
			const id = parentSession.parentId;
			const parent =
				lineage.has(id) || lineage.size >= 10 ? null : await lookup(id);
			if (!parent)
				throw new RpcError(
					"not_found",
					"The harness did not verify a supported root for this child",
				);
			lineage.add(id);
			parentSession = parent;
		}
		if (caller.closed.aborted)
			throw new RpcError("closed", "The child MCP connection closed");
		const parentId = this.registry.agentId(reg.harness, parentSession.id, null);
		let parent = this.registry.get(parentId);
		if (!parent || parent.status === "gone")
			parent = this.registry.upsert({
				harness: reg.harness,
				sessionId: parentSession.id,
				pid: null,
				cwd: parentSession.cwd,
				project: null,
				branch: null,
				tags: [],
				registered: false,
				meta: parentSession.title
					? { harnessName: parentSession.title, harnessNameSource: "auto" }
					: {},
			});
		await this.subagents.refresh(parentId);
		const id = `${parentId}${SUB_MARK}${child.id}`;
		const discovered = this.subagents.agentFor(id);
		const agent =
			this.registry.get(id) ??
			discovered ??
			(reg.harness === "codex"
				? ({
						...parent,
						id,
						name: child.title ?? "Codex subagent",
						sessionId: child.id,
						pid: null,
						tags: [],
						activity: null,
						inbound: "accept",
						createdAt: Date.now(),
						lastSeen: Date.now(),
						meta: { subagentOf: parentId, subagentKey: child.id },
					} satisfies Agent)
				: null);
		if (
			caller.closed.aborted ||
			!agent ||
			agent.sessionId !== child.id ||
			agent.harness !== reg.harness
		)
			throw new RpcError(
				"not_found",
				"The child could not be verified in its parent's session list",
			);
		const oldId = this.registry.agentId(reg.harness, child.id, null);
		const currentId = agentIdOf(caller.principal);
		if (currentId && currentId !== oldId && currentId !== id)
			throw new RpcError(
				"forbidden",
				"The MCP connection already has a different session",
			);
		// A shell command borrows its verified thread identity. It can run while
		// the child's MCP connection owns the inbox, including while idle.
		if (reg.role === "cli") {
			if (!this.registry.get(id)) {
				agent.cwd = child.cwd;
				agent.registered = false;
				if (!discovered) agent.meta.subagentOutboundOnly = "1";
				this.registry.registerSubagent(agent);
			}
			caller.principal = { kind: "agent", agentId: id };
			this.sessions.bind(caller);
			return agent;
		}

		if (
			[id, oldId].some((key) =>
				this.sessions
					.forAgent(key)
					.some((c) => c !== caller && this.sessions.role(c) === "mcp"),
			)
		)
			throw new RpcError(
				"session_claimed",
				"The child already has an MCP connection",
			);
		agent.cwd = child.cwd;
		agent.status = "busy";
		agent.registered = true;
		agent.meta.subagentNative = "1";
		if (!discovered) agent.meta.subagentOutboundOnly = "1";
		else delete agent.meta.subagentOutboundOnly;
		if (reg.capabilities?.includes("acks")) agent.meta.acks = "1";
		this.store.reassign(oldId, id);
		this.waiters.reassign(oldId, id);
		this.registry.delete(oldId);
		this.registry.registerSubagent(agent);
		caller.principal = { kind: "agent", agentId: id };
		this.sessions.bind(caller);
		agent.reach = this.registry.reachOf(agent);
		this.events.emit("agent", { action: "join", agent: toPublic(agent) });
		void this.deliveries.back(agent).catch(() => {});
		void this.subagents.refresh(parentId);
		return agent;
	}

	registerAgent(caller: Caller, reg: Registration) {
		if (
			isLocalSubagentId(
				this.registry.agentId(reg.harness, reg.sessionId, reg.pid),
			)
		)
			throw new RpcError(
				"forbidden",
				"subagent identity must be proved by its extension",
			);
		const protectedMeta = this.checkTakeover(caller, reg);
		const existingBeforeHello = this.registry.get(
			this.registry.agentId(reg.harness, reg.sessionId, reg.pid),
		);
		const previousReach = existingBeforeHello?.reach;
		const wasGone = existingBeforeHello?.status === "gone";
		// Sticky per agent: an MCP server with the ack tools makes its agent acks-capable.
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
		if (conversationScope(agent)) this.history.remember(agent);
		// A connection that says hello again under a new id moves over.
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
				// Its process switched sessions (Claude's /resume, /clear): one
				// process is one agent, and the old session's identity stays behind.
				this.registry.retireSession(previous, agent);
			} else {
				// The harness named its session late (Codex learned its thread).
				this.store.reassign(previousId, agent.id);
				this.waiters.reassign(previousId, agent.id);
				// The new id inherits the old name only once nothing else holds it,
				// and only over a default name (never a chosen or harness one).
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
		// Tracked messages an earlier session got go again; then anything that
		// arrived while the session had no pulsar connection is pushed.
		const role = reg.role;
		if (nativeOmp && role === "extension") {
			this.ompSessions.set(agent, {
				reported: reg.resumeKey ?? "",
				file: reg.sessionFile,
			});
		} else if (existingHint) this.ompSessions.set(agent, existingHint);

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
							);
					}
				}
				if (role === "extension" && conversationScope(agent))
					await this.flushConversation(agent);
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
					);
				else if (!this.registry.closed)
					await this.router.releaseNextTurn(agent);
			} catch (e) {
				// The store closed under a test or a stopping daemon; nothing is lost.
				daemonLog(`delivery after hello failed: ${(e as Error).message}`);
			}
		})();
		return agent;
	}

	private verifyOmpSession(agent: Agent, fresh = false): Promise<void> {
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

	private async flushConversation(agent: Agent) {
		if (agent.inbound !== "accept" || !this.sessions.extensionFor(agent.id))
			return;
		await this.router.releaseHeld(agent);
		await this.router.flushQueued(agent, this.deliveries.config.maxAttempts);
	}

	/**
	 * A hello for an agent that is already live must be that agent: refused
	 * when its process differs from the one recorded, or when it would be a
	 * second extension (the one that receives pushes). A live agent's push
	 * path (`meta.socket`) is never replaced by a registration. Returns the
	 * meta to apply.
	 */
	private checkTakeover(
		caller: Caller,
		reg: Registration,
	): Record<string, string> {
		const meta = { ...(reg.meta ?? {}) };
		const id = this.registry.agentId(reg.harness, reg.sessionId, reg.pid);
		const existing = this.registry.get(id);
		if (!existing || existing.status === "gone") return meta;
		const claimed = () =>
			new RpcError(
				"session_claimed",
				`${id} is live in another process; a client may only speak as its own session`,
			);
		if (existing.pid && reg.pid && existing.pid !== reg.pid) throw claimed();
		if (reg.role === "extension") {
			const others = this.sessions
				.forAgent(id)
				.filter((c) => c !== caller && this.sessions.role(c) === "extension");
			// The same process reconnecting (its old connection not yet seen as
			// closed, or a client that opens a new one per retry) replaces its old
			// extension connection; refusing it makes such clients retry forever.
			// The pid is the client's own claim either way, so a same-pid
			// "second extension" proves nothing a refusal would protect.
			if (others.length > 0 && !(existing.pid && existing.pid === reg.pid))
				throw claimed();
			// A client that never closes its old connections can't pile them up.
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

	/** An agent as callers see it (no driver meta). */
	publicAgent(agent: Agent): PublicAgent {
		return this.registry.view(agent);
	}

	/** Unread inbox messages for `agent` in its active conversation scope. */
	unreadFor(agent: Agent): number {
		return this.store.unreadCount(agent.id, conversationScope(agent));
	}

	/** Runs one request for a caller. `hello` belongs to the transport. */
	async handle(
		caller: Caller,
		method: string,
		p: Record<string, unknown>,
	): Promise<unknown> {
		if (!isOp(method) || method === "hello")
			throw new RpcError("unknown_method", `unknown method ${method}`);
		this.authorize(
			caller.principal,
			method,
			typeof p.agent === "string" ? p.agent : undefined,
		);
		const { registry, mailbox } = this;
		const claudeChild = this.claudeChildHooks.source(caller, method);
		const callerId = agentIdOf(caller.principal);
		if (
			callerId &&
			method !== "acp.tool.bind" &&
			this.sessions.role(caller) === "cli" &&
			!this.claudeChildHooks.hasBinding(caller)
		) {
			const agent = registry.get(callerId);
			if (agent?.harness === "qwen" && agent.meta.acp === "1")
				throw new RpcError(
					"forbidden",
					"Qwen did not verify this tool's calling session.",
				);
		}
		switch (method) {
			case "status":
				if (
					callerId &&
					registry.get(callerId) &&
					registry.sharedActor(registry.get(callerId)!)
				)
					return {
						version: VERSION,
						protocol: PROTOCOL_VERSION,
						agents: registry.live().filter((a) => registry.isShared(a)).length,
					};
				return {
					version: VERSION,
					protocol: PROTOCOL_VERSION,
					pid: process.pid,
					// Run by launchd/systemd, or started on demand by a client.
					service: this.serviceMode,
					// Whether the app is served, or why not and when the next try is.
					app: this.appStatus(),
					agents: registry.live().length,
					connections: this.sessions.size,
					// Whether anything blocks the daemon (doctor warns on stalls).
					eventLoop: this.lag.stats(),
					exec: execStats(),
					jobs: this.jobs.stats(),
					// The pool as this daemon's federation sees it (doctor shows it).
					...(registry.pool ? { pool: registry.pool.machines() } : {}),
					// Claude sessions still on a hook without `--timeout` (doctor).
					oldHookSessions: this.approvals.oldHookSessions(),
					// App load errors reported by devices lately (doctor notes them).
					clientErrors: this.clientErrors.summary(),
				};
			case "whoami": {
				const me = claudeChild ?? registry.self(caller);
				return {
					agent: this.publicAgent(me),
					unread: this.store.unreadCount(me.id, conversationScope(me)),
				};
			}
			case "list":
				return registry.list(
					String(p.selector ?? "*"),
					Boolean(p.includeGone),
					claudeChild ?? (callerId ? registry.get(callerId) : undefined),
				);
			case "send":
				if (p.replyTo != null)
					throw new RpcError("bad_request", "use reply to answer a message");
				return await mailbox.send(claudeChild ?? registry.sender(caller), {
					to: String(p.to ?? ""),
					body: String(p.body ?? ""),
					priority: (p.priority as Priority) ?? "normal",
					replyTo: null,
					expectReply: Boolean(p.expectReply),
					...(isRecord(p.payload)
						? { payload: p.payload as unknown as HitlPayload }
						: {}),
					...(p.title !== undefined ||
					p.goal !== undefined ||
					p.kind !== undefined ||
					p.members !== undefined ||
					p.pinned !== undefined
						? {
								room: {
									...(typeof p.title === "string" ? { title: p.title } : {}),
									...(typeof p.goal === "string" || p.goal === null
										? { goal: p.goal }
										: {}),
									...(p.kind === "room" ||
									p.kind === "swarm" ||
									p.kind === "committee"
										? { kind: p.kind }
										: {}),
									...(Array.isArray(p.members)
										? { members: p.members.map(String) }
										: {}),
									...(typeof p.pinned === "boolean"
										? { pinned: p.pinned }
										: {}),
								},
							}
						: {}),
				});
			case "reply":
				return await mailbox.reply(
					claudeChild ?? registry.sender(caller),
					String(p.messageId ?? ""),
					String(p.body ?? ""),
					(p.priority as Priority) ?? "normal",
				);
			case "inbox": {
				const sender = claudeChild ?? registry.sender(caller);
				if (typeof p.target === "string" && p.target.trim()) {
					const rawTarget = p.target.trim();
					const addr = parseAddress(rawTarget);
					if (addr.kind !== "room") {
						throw new RpcError(
							"bad_request",
							`inbox target expects room:<slug>, got "${rawTarget}".`,
						);
					}
					const detail = this.rooms.get(addr.slug, {
						sinceSeq:
							typeof p.sinceSeq === "number"
								? Math.trunc(p.sinceSeq)
								: undefined,
						limit: clampInt(p.limit, 50, 1, 200),
						readerId: sender.id,
						markRead: p.markRead !== false,
					});
					return {
						...detail,
						text: this.rooms.formatRoomOverview(detail),
					};
				}
				return mailbox.inbox(
					sender,
					p.markRead !== false,
					clampInt(p.limit, 20, 1, 100),
				);
			}
			case "set_identity": {
				const me = claudeChild ?? registry.self(caller);
				const changeIdentity = (params: Record<string, unknown>) => {
					let next = params;
					if (
						typeof params.inheritFrom === "string" &&
						params.inheritFrom.trim()
					) {
						const rawRef = params.inheritFrom.trim();
						const addr = parseAddress(rawRef);
						if (addr.kind !== "agent")
							throw new RpcError(
								"bad_request",
								`inherit_from requires an agent:<name-or-id> address, got "${rawRef}".`,
							);
						const ref = addr.target;
						const resolvedId = this.resolveInspected(ref, caller.principal);
						if (!resolvedId) throw new RpcError("not_found", `no agent ${ref}`);
						const src = registry.find(resolvedId);
						const saved = !src ? this.store.loadIdentity(resolvedId) : null;
						const srcTags = (src?.tags ?? saved?.tags ?? []).filter(
							(t) =>
								!isAutoTag(t) && !t.startsWith("needs:") && t !== "handed-off",
						);
						const ownAdd = Array.isArray(params.tagsAdd)
							? params.tagsAdd.map(String)
							: [];
						const mergedTags = [...new Set([...srcTags, ...ownAdd])];
						const explicitActivity =
							typeof params.activity === "string"
								? params.activity
								: typeof params.summary === "string"
									? params.summary
									: (src?.activity ?? saved?.activity ?? undefined);
						if (src && !isRemote(src) && src.id !== me.id)
							registry.markHandedOff(src, me.id);
						next = {
							...params,
							...(mergedTags.length ? { tagsAdd: mergedTags } : {}),
							...(explicitActivity !== undefined
								? { activity: explicitActivity }
								: {}),
						};
					}
					const result = registry.setIdentity(
						claudeChild ?? registry.self(caller),
						next,
					);
					if (claudeChild?.meta.subagentOf)
						void this.subagents.refresh(claudeChild.meta.subagentOf);
					return result;
				};
				// A folder that exists, with its git info warmed for at most 250 ms
				// (async: other requests go on); a slower answer is applied later.
				// The agent is looked up again after each wait: a scan may have
				// replaced its record meanwhile.
				if (typeof p.cwd === "string") {
					const cwd = p.cwd;
					const exists =
						cwd.startsWith("/") &&
						(await access(cwd).then(
							() => true,
							() => false,
						));
					if (!exists) {
						const { cwd: _dropped, ...rest } = p;
						return changeIdentity(rest);
					}
					await Promise.race([
						gitInfoAsync(cwd, { lane: "user" }),
						new Promise((r) => setTimeout(r, 250).unref?.()),
					]);
				}
				return changeIdentity(p);
			}
			case "set_status": {
				const me = registry.self(caller);
				const status = p.status as AgentStatus;
				if (status === "busy" || status === "idle") {
					registry.setStatus(me, status);
					this.router.reportStatus(caller, me, status);
				}
				return { ok: true };
			}
			case "msg.ack":
				return this.deliveries.ack(
					claudeChild ?? registry.self(caller),
					String(p.messageId ?? ""),
				);
			case "msg.done": {
				const me = claudeChild ?? registry.sender(caller);
				const id = String(p.messageId ?? "");
				const result = typeof p.result === "string" ? p.result.trim() : "";
				// A result is the answer: it goes to the sender as a reply (even if
				// offline, queued in its inbox). Done is recorded either way, so
				// finished work is never redelivered when sending fails (e.g. rate limit).
				let unsent: unknown = null;
				let sent: { message: Message; receipts: Receipt[] } | null = null;
				if (result)
					try {
						sent = await mailbox.reply(me, id, result, "normal");
					} catch (e) {
						if (e instanceof RpcError && e.code === "conflict") throw e;
						unsent = e;
					}
				const done = this.deliveries.markDone(
					claudeChild ?? registry.self(caller),
					id,
				);
				if (unsent) throw unsent;
				return sent ? { ...done, reply: sent } : done;
			}
			case "msg.nack": {
				const me = claudeChild ?? registry.self(caller);
				if (p.unconfirmed === true) {
					if (
						me.meta.acp !== "1" ||
						this.sessions.extensionFor(me.id) !== caller
					)
						throw new RpcError(
							"forbidden",
							"Only the managed session bridge can report an unconfirmed handoff.",
						);
					return this.deliveries.unconfirmed(
						me,
						String(p.messageId ?? ""),
						String(p.reason ?? "the provider did not confirm submission").slice(
							0,
							500,
						),
					);
				}
				return await this.deliveries.nack(
					me,
					String(p.messageId ?? ""),
					String(p.reason ?? "no reason given").slice(0, 500),
					p.retry === true,
				);
			}
			case "harness_name": {
				// The pi/omp extension reports its host's session name (and renames).
				const me = registry.self(caller);
				// An empty name: the session has none now (pi/omp `/new`).
				registry.applyHarnessName(
					me,
					typeof p.name === "string" ? p.name : "",
					p.source === "auto" ? "auto" : "user",
				);
				return { ok: true };
			}
			case "resume_key": {
				const me = registry.self(caller);
				const key = String(p.key ?? "").slice(0, 200);
				if (me.harness === "omp" && !me.sessionId && me.meta.acp !== "1") {
					if (caller !== this.sessions.extensionFor(me.id))
						throw new RpcError(
							"forbidden",
							"Only the OMP extension can report a session change.",
						);
					const file = typeof p.file === "string" ? p.file : undefined;
					const prior = this.ompSessions.get(me);
					if (prior?.reported !== key || prior?.file !== file) {
						this.history.remember(me);
						delete me.meta.resumeKey;
						delete me.meta.ompVerifiedKey;
						this.ompSessions.set(me, { reported: key, file });
						this.ompReads.delete(me);
					}
					await this.verifyOmpSession(me, true);
					return { ok: true };
				}
				if (key && me.meta.resumeKey !== key) {
					this.history.remember(me);
					me.meta.resumeKey = key;
					if (conversationScope(me)) this.history.remember(me);
					await this.deliveries.back(me);
					if (conversationScope(me)) await this.flushConversation(me);
				}
				return { ok: true };
			}
			case "nack":
				mailbox.nack(
					registry.self(caller),
					String(p.messageId),
					String(p.reason ?? "unknown"),
				);
				return { ok: true };
			case "ack":
				mailbox.ack(
					registry.self(caller),
					String(p.messageId),
					String(p.via ?? "extension"),
				);
				return { ok: true };
			case "wait": {
				const sender = claudeChild ?? registry.sender(caller);
				const parsed = parseWaitTarget(String(p.for ?? "message"));
				if (parsed.kind === "idle")
					await this.subagents.refreshWaitTarget(parsed.target, sender);
				return await mailbox.wait(caller, sender, p);
			}
			case "history":
				return mailbox.history(claudeChild ?? registry.sender(caller), p);
			case "tail":
				this.tail(caller);
				return { ok: true };
			case "transcript.read":
				return await this.readTranscript(caller, p);
			case "agents.inspect": {
				const rawAgent = String(p.agent ?? "");
				const addr = parseAddress(rawAgent);
				if (addr.kind === "room") {
					const detail = this.rooms.get(addr.slug, {
						limit: clampInt(p.limit, 30, 1, 200),
						readerId:
							caller.principal.kind === "agent"
								? caller.principal.agentId
								: OPERATOR_ID,
						markRead: false,
					});
					return { text: this.rooms.formatRoomOverview(detail), detail };
				}
				if (addr.kind === "lane") {
					const detail = this.lanes.get(addr.slug);
					if (!detail)
						throw new RpcError("not_found", `No lane lane:${addr.slug}.`);
					return { text: laneDetailText(detail), detail };
				}
				if (addr.kind !== "agent")
					throw new RpcError(
						"bad_request",
						`inspect_agent requires agent:<name-or-id> or room:<slug>, got "${rawAgent}".`,
					);
				return await this.inspector.inspect(
					caller.principal,
					addr.target,
					inspectInput(p),
				);
			}
			case "kimi.send.confirm": {
				const root = registry.self(caller);
				if (
					root.harness !== "kimi" ||
					root.meta.acp !== "1" ||
					root.meta.kimiKap !== "1" ||
					caller !== this.sessions.extensionFor(root.id) ||
					p.rootId !== root.sessionId ||
					typeof p.ticket !== "string" ||
					!/^[a-zA-Z0-9]{6}\.[a-f0-9]{32}$/.test(p.ticket) ||
					typeof p.agent !== "string" ||
					(p.kind !== "list" &&
						p.kind !== "inbox" &&
						p.kind !== "reply" &&
						p.kind !== undefined)
				)
					throw new RpcError(
						"forbidden",
						"A verified command from the owning Kimi session is required.",
					);
				const sender =
					p.agent === "main"
						? root
						: /^agent-\d{1,10}$/.test(p.agent)
							? await this.acpInteractionChild(
									caller,
									`${root.sessionId}/agents/${p.agent}`,
								)
							: null;
				if (!sender)
					throw new RpcError("forbidden", "The Kimi actor is unavailable.");
				if (
					caller.closed.aborted ||
					caller !== this.sessions.extensionFor(root.id)
				)
					throw new RpcError("forbidden", "The owning Kimi session closed.");
				if (p.kind === "list" || p.kind === "inbox") {
					const after = p.after;
					if (
						p.to !== undefined ||
						p.body !== undefined ||
						p.messageId !== undefined ||
						(after !== undefined &&
							(typeof after !== "string" ||
								!/^[a-zA-Z0-9._+@:/-]{1,512}(?:~[0-9]{1,8})?$/.test(after)))
					)
						throw new RpcError("bad_request", "Invalid Kimi read arguments.");
					if (p.kind === "list") {
						const candidates = registry
							.list("*", false, sender)
							.filter(
								(a) =>
									a.id !== sender.id &&
									a.id > (after ?? "") &&
									/^[a-zA-Z0-9._+@:/-]{1,512}$/.test(a.id) &&
									a.id.includes(":"),
							)
							.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
						const agents = candidates.slice(0, 30).map((a) => ({
							cursor: a.id,
							value: { id: a.id, name: a.name.slice(0, 100), status: a.status },
						}));
						return kimiActorResult(
							"available recipients",
							"agents",
							agents,
							candidates.length > agents.length,
						);
					}
					const [id, rawOffset] = after?.split("~") ?? [];
					const offset = Number(rawOffset ?? 0);
					const previous =
						id && this.store.receipt(id, sender.id)
							? this.store.getMessage(id)
							: null;
					if (id && !previous)
						throw new RpcError(
							"bad_request",
							"Inbox cursor is unavailable for this actor.",
						);
					const pending = this.store.unread(
						sender.id,
						11,
						previous ?? undefined,
					);
					const active =
						offset &&
						previous &&
						this.store.receipt(previous.id, sender.id)?.state === "queued"
							? previous
							: null;
					const messages = active ? [active, ...pending] : pending;
					const rows: { value: object; cursor: string }[] = [];
					let split = false;
					for (const message of messages.slice(0, 10)) {
						const start = message === active ? offset : 0;
						if (start >= message.body.length && start !== 0)
							throw new RpcError(
								"bad_request",
								"Inbox cursor is outside the message.",
							);
						let end = Math.min(start + 800, message.body.length);
						// Keep UTF-16 surrogate pairs together across page boundaries.
						const last = message.body.charCodeAt(end - 1);
						if (end < message.body.length && last >= 0xd800 && last <= 0xdbff)
							end--;
						split = end < message.body.length;
						rows.push({
							value: {
								id: message.id,
								from: registry.messageFor(message, sender).fromId,
								body: message.body.slice(start, end),
								offset: start,
								bodyTruncated: split,
							},
							cursor: split ? `${message.id}~${end}` : message.id,
						});
						if (split) break;
					}
					return kimiActorResult(
						"unread inbox",
						"messages",
						rows,
						split || messages.length > rows.length,
					);
				}
				if (p.kind === "reply") {
					if (
						p.to !== undefined ||
						typeof p.messageId !== "string" ||
						!/^m_[a-zA-Z0-9_-]{1,120}$/.test(p.messageId) ||
						typeof p.body !== "string"
					)
						throw new RpcError(
							"bad_request",
							"A message ID and reply body are required.",
						);
					if (!this.store.receipt(p.messageId, sender.id))
						throw new RpcError(
							"forbidden",
							"That message was not addressed to this Kimi actor.",
						);
					return await mailbox.reply(sender, p.messageId, p.body, "normal");
				}
				if (typeof p.to !== "string" || typeof p.body !== "string")
					throw new RpcError(
						"bad_request",
						"A recipient and message body are required.",
					);
				const priority = p.priority ?? "normal";
				if (
					(priority !== "normal" &&
						priority !== "urgent" &&
						priority !== "fyi") ||
					(p.expectReply !== undefined && typeof p.expectReply !== "boolean")
				)
					throw new RpcError("bad_request", "Invalid Kimi send flags.");
				const targetId = stripAgentPrefix(p.to);
				const target = registry.find(targetId);
				if (!target || target.status === "gone" || target.id === sender.id)
					throw new RpcError(
						"no_recipients",
						"No live recipient with that agent ID.",
					);
				return await mailbox.send(
					sender,
					{
						to: agentAddr(target.id),
						body: p.body,
						expectReply: p.expectReply === true,
						replyTo: null,
						priority,
					},
					[target],
					`m_ks${p.ticket.slice(7)}`,
				);
			}
			case "acp.tool.bind": {
				const parent = registry.self(caller),
					owner = this.sessions.extensionFor(parent.id);
				if (
					!owner ||
					parent.meta.acpToolScope !== "1" ||
					this.sessions.role(caller) !== "cli" ||
					typeof p.proof !== "string" ||
					!/^[a-f0-9]{64}$/.test(p.proof) ||
					typeof p.callId !== "string" ||
					!/^[A-Za-z0-9_-]{1,160}$/.test(p.callId) ||
					typeof p.tool !== "string" ||
					!/^[a-z_]{1,50}$/.test(p.tool)
				)
					throw new RpcError("forbidden", "No managed MCP tool scope.");
				const resolved = await this.controls.askExtension(parent, {
					kind: "acp.tool.scope",
					...(parent.harness === "kilo" && { lineage: p.lineage }),
					callId: p.callId,
					proof: p.proof,
					tool: p.tool,
				});
				if (
					resolved?.result !== "ok" ||
					typeof resolved.sessionId !== "string" ||
					caller.closed.aborted ||
					owner !== this.sessions.extensionFor(parent.id)
				)
					throw new RpcError(
						"forbidden",
						"The provider did not verify the calling session.",
					);
				if (resolved.sessionId === parent.sessionId) {
					if (parent.harness === "qwen")
						this.claudeChildHooks.bindManagedRoot(
							caller,
							parent,
							() => this.sessions.extensionFor(parent.id) === owner,
							p.tool,
						);
					return { agent: this.publicAgent(parent) };
				}
				if (parent.harness === "antigravity") {
					const { waitForAntigravityChild } = await import(
						"../harnesses/antigravity-children.ts"
					);
					if (
						!parent.sessionId ||
						!(await waitForAntigravityChild(
							parent.sessionId,
							resolved.sessionId,
							caller.closed,
						))
					) {
						throw new RpcError(
							"forbidden",
							"Antigravity did not verify the active descendant.",
						);
					}
				}
				const target = await this.acpInteractionChild(
					owner,
					resolved.sessionId,
				);
				if (!target || caller.closed.aborted)
					throw new RpcError("forbidden", "The managed child is unavailable.");
				return {
					agent: this.publicAgent(
						this.claudeChildHooks.bindManaged(
							caller,
							owner,
							() => {
								const current = this.subagents.agentFor(target.id);
								return (
									owner === this.sessions.extensionFor(parent.id) &&
									!!current &&
									current.status !== "gone"
								);
							},
							parent,
							target,
							p.tool,
						),
					),
				};
			}
			case "claude.subagent.bind":
				return {
					agent: this.publicAgent(
						await this.claudeChildHooks.bind(caller, p.proof, p.tool),
					),
				};
			case "native.hook.continue":
			case "native.hook.collect": {
				const me = registry.self(caller);
				const root = me.meta.subagentOf ? registry.get(me.meta.subagentOf) : me;
				if (
					this.sessions.role(caller) !== "cli" ||
					!root?.pid ||
					!root.sessionId ||
					root.status === "gone" ||
					!me.sessionId ||
					root.pid !== p.pid ||
					me.sessionId !== p.sessionId ||
					me.status === "gone" ||
					me.meta.acp === "1" ||
					me.harness !== "antigravity"
				)
					throw new RpcError(
						"forbidden",
						"Hook does not match a native conversation.",
					);
				if (p.phase === "pre-tool" && !this.interrupts.hooks.has(me.id))
					return { messages: [] };
				if (
					root === me &&
					registry.hasNativeHook(me) &&
					!this.interrupts.hooks.has(me.id) &&
					!registry.needsNativeTurnStatus(me, p.status) &&
					this.router.canSkipNativeHook(me.id, p.invocation === 0)
				)
					return { messages: [] };
				const host = await driverFor(me.harness)?.verifyWakeHost?.(
					root.pid,
					root.sessionId,
				);
				if (!host || caller.closed.aborted)
					throw new RpcError(
						"forbidden",
						"Native conversation is no longer active.",
					);
				const stop = method === "native.hook.continue";
				if (
					stop &&
					(typeof p.stopExecution !== "number" ||
						!Number.isSafeInteger(p.stopExecution) ||
						p.stopExecution < 0)
				)
					return { messages: [] };
				const pre =
					typeof p.invocation === "number" &&
					Number.isSafeInteger(p.invocation) &&
					p.invocation >= 0;
				const birth =
					(root === me && typeof p.hookRevision === "string") ||
					stop ||
					(p.phase === "end" && p.interrupted === true) ||
					pre ||
					this.interrupts.hooks.has(me.id)
						? await processStart(root.pid, "user")
						: null;
				if (root === me && birth && typeof p.hookRevision === "string")
					await registry.refreshNativeHooks();
				if (caller.closed.aborted || this.stopped) return { messages: [] };
				const firstObservation = !registry.hasNativeHook(me);
				if (root === me) registry.noteNativeHook(me, birth, p.hookRevision);
				if (firstObservation) await this.subagents.refresh(root.id);
				const current =
					root === me ? registry.get(me.id) : this.subagents.localTarget(me.id);
				const liveRoot = registry.get(root.id);
				if (
					!current ||
					!liveRoot ||
					liveRoot.status === "gone" ||
					liveRoot.pid !== p.pid ||
					liveRoot.sessionId !== root.sessionId ||
					(birth &&
						liveRoot.meta.processStart &&
						birth !== liveRoot.meta.processStart) ||
					current.sessionId !== p.sessionId ||
					current.status === "gone" ||
					current.meta.acp === "1"
				)
					return { messages: [] };
				if (p.phase === "pre-tool") {
					return {
						messages: [],
						denyTool: this.interrupts.hooks.shouldDenyTool(
							current,
							Number(p.pid),
							birth,
						),
					};
				}
				if (
					this.interrupts.hooks.consume(
						current,
						Number(p.pid),
						birth,
						p.phase,
						p.initialNumSteps,
						p.invocationNum,
					)
				)
					return { messages: [], terminate: true };
				if (stop || p.phase === "end") {
					if (!stop && birth && p.status === "idle" && p.interrupted === true)
						this.router.retainNativeNextTurn(current);
					const continueTurn =
						stop &&
						!!birth &&
						this.router.planNativeContinuation(
							current,
							birth,
							Number(p.stopExecution),
						);
					if (!continueTurn && p.status === "idle") {
						registry.noteNativeTurnStatus(current, "idle");
						if (registry.wakeRelay(current))
							void this.router.releaseNextTurn(current);
					}
					return stop ? { messages: [], continueTurn } : { messages: [] };
				}
				if (pre && p.status === "busy")
					registry.noteNativeTurnStatus(current, "busy");
				return {
					messages: this.router.takeForHook(
						caller,
						current,
						p.first === true,
						pre && birth
							? { birth, invocation: Number(p.invocation) }
							: undefined,
					),
				};
			}
			case "claude.turn.observe": {
				const id = agentIdOf(caller.principal);
				const agent = id ? this.registry.get(id) : undefined;
				const before = agent && this.registry.claudeTurnStops.can(agent);
				const stop = await this.registry.claudeTurnStops.observe(agent, p);
				if (agent && before !== this.registry.claudeTurnStops.can(agent))
					this.events.emit("agent", {
						action: "update",
						agent: toPublic(agent),
					});
				return { stop };
			}
			case "claude.subagent.collect":
				return await this.claudeChildHooks.collect(caller, p);
			case "claude.subagent.confirm":
				return this.claudeChildHooks.confirm(caller);
			case "approval.request": {
				// Stopping (an upgrade, a restart): the hook asks the next daemon.
				if (this.approvals.stopping) return { decision: null, retry: true };
				const decision = await this.approvals.request(
					caller,
					approvalRequest(p),
				);
				return !decision && this.approvals.stopping
					? { decision: null, retry: true }
					: { decision };
			}
			case "interaction.ask":
				return {
					result: await this.approvals.ask(
						caller,
						interactionRequest(p),
						await this.acpInteractionChild(caller, p.childSessionId),
					),
				};
			case "acp.pi.steer":
			case "acp.steer": {
				const me = registry.self(caller);
				const owner = me.meta.acpSteerOwner ?? me.meta.acpPiOwner;
				if (
					(me.harness !== "pi" &&
						(me.harness !== "dirac" || method !== "acp.steer")) ||
					me.meta.acp !== "1" ||
					this.sessions.extensionFor(me.id) !== caller ||
					!owner
				)
					throw new RpcError(
						"forbidden",
						"This connection does not own managed ACP steering",
					);
				const messageId = String(p.messageId ?? "");
				if (p.phase === "reserve")
					return {
						ok: this.store.reserveAcpSteer(messageId, me.id, owner, me.harness),
					};
				if (
					p.phase !== "injected" &&
					p.phase !== "later" &&
					p.phase !== "uncertain"
				)
					throw new RpcError(
						"bad_request",
						"Invalid managed ACP steering phase",
					);
				this.deliveries.finishAcpSteer(me, messageId, p.phase);
				return { ok: true };
			}
			case "acp.usage.turn": {
				const me = registry.self(caller);
				if (
					!me.sessionId ||
					me.meta.acp !== "1" ||
					caller !== this.sessions.extensionFor(me.id)
				)
					throw new RpcError(
						"forbidden",
						"Only the owning ACP connection can report turn usage.",
					);
				if (
					storeAcpTurnUsage(
						this.store,
						{ ...me, sessionId: me.sessionId },
						{
							id: p.id,
							at: p.at,
							usage: p.usage,
						},
					)
				)
					this.events.emit("usage", { at: Date.now() });
				return { ok: true };
			}
			case "acp.notice": {
				const me = registry.self(caller);
				if (me.meta.acp !== "1" || caller !== this.sessions.extensionFor(me.id))
					throw new RpcError(
						"forbidden",
						"Only the owning ACP connection can send session notices.",
					);
				const target = await this.acpInteractionChild(caller, p.childSessionId);
				const notice = sessionNotice(target?.id ?? me.id, p);
				if (!notice)
					throw new RpcError("bad_request", "A session notice needs a title.");
				this.events.emit("sessionNotice", notice);
				return { ok: true };
			}
			case "pi.child":
				return this.piChildren.handle(caller, p);
			case "acp.children": {
				const me = registry.self(caller);
				if (me.meta.acp !== "1" || caller !== this.sessions.extensionFor(me.id))
					throw new RpcError(
						"forbidden",
						"only the owning ACP connection can update subagents",
					);
				void this.subagents.refresh(me.id);
				return { ok: true };
			}
			case "interaction.local":
				return {
					ok: this.approvals.answeredLocally(
						caller,
						String(p.ref ?? ""),
						await this.acpInteractionChild(caller, p.childSessionId),
					),
				};
			case "passkeys.list":
				return { passkeys: this.approvals.listPasskeys(caller.principal) };
			case "pool.list":
				return this.poolAdmin.list(caller.principal);
			case "pool.change":
				return await this.poolAdmin.change(
					caller,
					String(p.verb ?? "") as PoolVerb,
					String(p.target ?? ""),
					Number(p.pid) || undefined,
				);
			case "passkeys.remove":
				return {
					removed: await this.removePasskey(
						caller,
						String(p.id ?? ""),
						Number(p.pid) || undefined,
					),
				};
			case "presence.word":
				return this.presence.word(
					caller,
					String(p.ticket ?? ""),
					String(p.word ?? ""),
				);
			case "stop": {
				const rawAgent = String(p.agent ?? "");
				const addr = parseAddress(rawAgent);
				if (addr.kind !== "agent")
					throw new RpcError(
						"bad_request",
						`stop requires an agent:<name-or-id> address, got "${rawAgent}".`,
					);
				return await this.stopAgent(caller.principal, addr.target);
			}
			case "lookup":
				return await this.askPool(
					{
						question: String(p.question ?? ""),
						...(typeof p.selector === "string" ? { selector: p.selector } : {}),
					},
					caller.principal,
				);
			case "wake_result":
				return this.router.wakeResult(caller, p);
			case "interrupt_result":
				return this.interrupts.answer(registry.self(caller).id, p);
			case "control_result": {
				const me = registry.self(caller);
				return caller === this.sessions.extensionFor(me.id)
					? this.controls.answer(me.id, p)
					: { ok: false };
			}
			case "manage_agent":
				return await this.agentControl.execute(caller, p);
			case "checkpoints.list": {
				const rawAgent = String(p.agent ?? "");
				const addr = parseAddress(rawAgent);
				if (addr.kind !== "agent")
					throw new RpcError(
						"bad_request",
						`checkpoints.list requires an agent:<name-or-id> address, got "${rawAgent}".`,
					);
				const sender =
					caller.principal.kind === "agent"
						? registry.self(caller)
						: registry.operator();
				const found = registry.resolveAgentAddress(addr.target, sender)[0];
				if (!found)
					throw new RpcError("not_found", `No agent matches "${rawAgent}".`);
				return this.agentCheckpoints(found.id, caller.principal);
			}
			case "git.why":
				return await this.gitWhy(
					String(p.sha ?? ""),
					typeof p.repoRoot === "string" ? p.repoRoot : undefined,
					caller.principal,
				);
			case "fleet.status":
				return await this.fleetStatus(caller.principal);
			case "rooms.list":
				return this.listRooms(caller.principal, p.includeArchived === true);
			case "rooms.get":
				return this.getRoom(caller.principal, String(p.slug ?? ""), {
					...(typeof p.sinceSeq === "number"
						? { sinceSeq: Math.trunc(p.sinceSeq) }
						: {}),
					limit: clampInt(p.limit, 100, 1, 200),
					markRead: p.markRead !== false,
				});
			case "rooms.create":
				return await this.createRoom(caller.principal, {
					slug: String(p.slug ?? ""),
					...(typeof p.title === "string" ? { title: p.title } : {}),
					...(typeof p.goal === "string" || p.goal === null
						? { goal: p.goal }
						: {}),
					...(p.kind === "room" || p.kind === "swarm" || p.kind === "committee"
						? { kind: p.kind }
						: {}),
					...(Array.isArray(p.members)
						? { members: p.members.map(String) }
						: {}),
				});
			case "rooms.post":
				return await this.postRoomMessage(
					caller.principal,
					String(p.slug ?? ""),
					{
						body: String(p.body ?? ""),
						...(typeof p.title === "string" ? { title: p.title } : {}),
						...(typeof p.goal === "string" || p.goal === null
							? { goal: p.goal }
							: {}),
						...(p.kind === "room" ||
						p.kind === "swarm" ||
						p.kind === "committee"
							? { kind: p.kind }
							: {}),
						...(Array.isArray(p.members)
							? { members: p.members.map(String) }
							: {}),
						...(p.priority === "urgent" ||
						p.priority === "normal" ||
						p.priority === "fyi"
							? { priority: p.priority }
							: {}),
						...(typeof p.pinned === "boolean" ? { pinned: p.pinned } : {}),
						...(typeof p.replyTo === "string" || p.replyTo === null
							? { replyTo: p.replyTo }
							: {}),
					},
				);
			case "rooms.join":
				return await this.joinRoom(
					caller.principal,
					String(p.slug ?? ""),
					String(p.member ?? ""),
					(p.role as RoomRole) ?? "member",
				);
			case "rooms.leave":
				return this.leaveRoom(
					caller.principal,
					String(p.slug ?? ""),
					String(p.memberId ?? ""),
				);
			case "rooms.pin":
				return this.pinRoomMessage(
					caller.principal,
					String(p.slug ?? ""),
					String(p.msgId ?? ""),
					p.pinned !== false,
				);
			case "rooms.archive":
				return this.archiveRoom(
					caller.principal,
					String(p.slug ?? ""),
					p.archived !== false,
				);
			case "rooms.committee":
				return await this.startCommittee(caller.principal, {
					topic: String(p.topic ?? ""),
					...(typeof p.slug === "string" ? { slug: p.slug } : {}),
					...(typeof p.title === "string" ? { title: p.title } : {}),
					...(Array.isArray(p.agentIds)
						? { agentIds: p.agentIds.map(String) }
						: {}),
				});
			case "rooms.advisor":
				return await this.startAdvisor(caller.principal, {
					question: String(p.question ?? ""),
					...(typeof p.targetAgentId === "string"
						? { targetAgentId: p.targetAgentId }
						: {}),
					...(typeof p.advisorId === "string"
						? { advisorId: p.advisorId }
						: {}),
					...(typeof p.slug === "string" ? { slug: p.slug } : {}),
					...(typeof p.title === "string" ? { title: p.title } : {}),
				});
			case "agent.attach_info":
				return await this.attachInfo(String(p.agent ?? ""), caller.principal);
			case "git.suggest":
				return await this.suggestGit(caller.principal, String(p.agent ?? ""), {
					kind: p.kind === "pr" ? "pr" : "commit",
					...(Array.isArray(p.files) ? { files: p.files.map(String) } : {}),
				});
			case "settings.integrations.read":
				authorize(caller.principal, "settings.integrations.read");
				return await this.integrationsStatus();
			case "forges.issues": {
				authorize(caller.principal, "forges.issues");
				const prov =
					p.provider === "github" ||
					p.provider === "gitlab" ||
					p.provider === "linear" ||
					p.provider === "jira"
						? p.provider
						: "all";
				return await listForgeIssues({
					cwd: typeof p.cwd === "string" && p.cwd.trim() ? p.cwd.trim() : null,
					provider: prov,
					...(typeof p.query === "string" ? { query: p.query } : {}),
					...(typeof p.limit === "number" ? { limit: p.limit } : {}),
				});
			}
			case "scripts.list": {
				const rawAgent = String(p.agent ?? "");
				const addr = parseAddress(rawAgent);
				if (addr.kind !== "agent")
					throw new RpcError(
						"bad_request",
						`scripts.list requires an agent:<name-or-id> address, got "${rawAgent}".`,
					);
				const sender =
					caller.principal.kind === "agent"
						? registry.self(caller)
						: registry.operator();
				const found = registry.resolveAgentAddress(addr.target, sender)[0];
				if (!found?.cwd) return { scripts: [] };
				return { scripts: await detectRepoScripts(found.cwd) };
			}
			case "scripts.exec": {
				if (caller.principal.kind === "agent")
					throw new RpcError(
						"forbidden",
						"Agents cannot run arbitrary scripts directly over RPC.",
					);
				const rawAgent = String(p.agent ?? "");
				const addr = parseAddress(rawAgent);
				if (addr.kind !== "agent")
					throw new RpcError(
						"bad_request",
						`scripts.exec requires an agent:<name-or-id> address, got "${rawAgent}".`,
					);
				const found = registry.resolveAgentAddress(
					addr.target,
					registry.operator(),
				)[0];
				if (!found?.cwd)
					throw new RpcError("not_found", "Agent workspace folder is unknown.");
				const scriptId = String(p.scriptId ?? "");
				if (!scriptId)
					throw new RpcError("bad_request", "scriptId is required.");
				return await runRepoScript(found.cwd, scriptId);
			}
			case "profiles.list":
				return { profiles: this.store.listProfiles() };
			case "profiles.save": {
				if (caller.principal.kind === "agent")
					throw new RpcError(
						"forbidden",
						"Agents cannot modify saved profiles.",
					);
				const name = String(p.name ?? "").trim();
				if (!name)
					throw new RpcError("bad_request", "Profile name is required.");
				return {
					profile: this.store.upsertProfile({
						...(typeof p.id === "string" && p.id ? { id: p.id } : {}),
						name,
						harness: typeof p.harness === "string" ? p.harness : null,
						model: typeof p.model === "string" ? p.model : null,
						effort: typeof p.effort === "string" ? p.effort : null,
						mode: typeof p.mode === "string" ? p.mode : null,
						worktree: p.worktree === true,
						copyEnv: p.copyEnv !== false,
						tags: Array.isArray(p.tags) ? p.tags.map(String) : [],
						promptPrefix:
							typeof p.promptPrefix === "string" ? p.promptPrefix : null,
						setupCmd: typeof p.setupCmd === "string" ? p.setupCmd : null,
					}),
				};
			}
			case "profiles.delete": {
				if (caller.principal.kind === "agent")
					throw new RpcError(
						"forbidden",
						"Agents cannot delete saved profiles.",
					);
				const idOrName = String(p.id ?? p.name ?? "");
				return { deleted: this.store.deleteProfile(idOrName) };
			}
			case "settings.control_policy": {
				if (p.policy !== undefined) {
					if (caller.principal.kind === "agent")
						throw new RpcError(
							"forbidden",
							"Agents cannot change the control policy.",
						);
					if (
						p.policy !== "confirm" &&
						p.policy !== "auto-owned" &&
						p.policy !== "deny"
					)
						throw new RpcError(
							"bad_request",
							'policy must be "confirm", "auto-owned", or "deny".',
						);
					this.store.setAgentControlPolicy(p.policy);
				}
				return { policy: this.store.getAgentControlPolicy() };
			}
			case "shutdown":
				if (this.serviceMode)
					throw new RpcError(
						"service_mode",
						"this daemon runs as a service; stop it with launchctl or systemctl",
					);
				this.onShutdown();
				return { ok: true };
			case "lanes.list":
				return {
					items: this.lanes.list({
						includeArchived: p.includeArchived === true,
					}),
				};
			case "lanes.get": {
				const d = this.lanes.get(stripLane(String(p.slug ?? "")));
				if (!d) throw new RpcError("not_found", `No lane ${p.slug}.`);
				return d;
			}
			case "lanes.create": {
				const c = callerIdent(caller, this.registry);
				return this.lanes.create(
					{
						slug: stripLane(String(p.slug ?? "")),
						title: String(p.title ?? ""),
						...(p.goal !== undefined
							? { goal: p.goal === null ? null : String(p.goal) }
							: {}),
						...(p.roomSlug !== undefined
							? {
									roomSlug:
										p.roomSlug === null ? null : stripRoom(String(p.roomSlug)),
								}
							: {}),
						...(Array.isArray(p.tasks) ? { tasks: asTaskInputs(p.tasks) } : {}),
					},
					c,
				);
			}
			case "lanes.add_tasks":
				return this.lanes.addTasks(
					stripLane(String(p.slug ?? "")),
					asTaskInputs(p.tasks),
				);
			case "lanes.claim": {
				const c = callerIdent(caller, this.registry);
				const task = this.lanes.claim(stripLane(String(p.slug ?? "")), c, {
					...(typeof p.leaseSec === "number" ? { leaseSec: p.leaseSec } : {}),
				});
				return { task };
			}
			case "lanes.heartbeat":
				return {
					task: this.lanes.heartbeat(
						String(p.taskId ?? ""),
						caller.principal.kind === "agent" ? caller.principal.agentId : null,
						typeof p.leaseSec === "number" ? p.leaseSec : undefined,
					),
				};
			case "lanes.complete":
				return {
					task: this.lanes.complete(
						String(p.taskId ?? ""),
						caller.principal.kind === "agent" ? caller.principal.agentId : null,
						typeof p.result === "string" ? p.result : null,
					),
				};
			case "lanes.fail":
				return {
					task: this.lanes.fail(
						String(p.taskId ?? ""),
						caller.principal.kind === "agent" ? caller.principal.agentId : null,
						typeof p.error === "string" ? p.error : null,
					),
				};
			case "lanes.requeue":
				return { task: this.lanes.requeue(String(p.taskId ?? "")) };
			case "lanes.cancel":
				return { task: this.lanes.cancel(String(p.taskId ?? "")) };
			case "schedules.list":
				return { items: this.schedules.list() };
			case "schedules.get": {
				const s = this.schedules.get(stripSchedule(String(p.id ?? "")));
				if (!s) throw new RpcError("not_found", `No schedule ${p.id}.`);
				return { schedule: s };
			}
			case "schedules.create": {
				const c = callerIdent(caller, this.registry);
				return {
					schedule: this.schedules.create(
						{
							name: String(p.name ?? ""),
							kind: p.kind === "heartbeat" ? "heartbeat" : "cron",
							...(p.expr !== undefined
								? { expr: p.expr === null ? null : String(p.expr) }
								: {}),
							...(typeof p.intervalSec === "number"
								? { intervalSec: p.intervalSec }
								: {}),
							target: String(p.target ?? ""),
							prompt: String(p.prompt ?? ""),
							...(typeof p.skipIfBusy === "boolean"
								? { skipIfBusy: p.skipIfBusy }
								: {}),
						},
						c,
					),
				};
			}
			case "schedules.update":
				return {
					schedule: this.schedules.update(
						stripSchedule(String(p.id ?? "")),
						asSchedulePatch(p),
					),
				};
			case "schedules.pause":
				return {
					schedule: this.schedules.pause(stripSchedule(String(p.id ?? ""))),
				};
			case "schedules.resume":
				return {
					schedule: this.schedules.resume(stripSchedule(String(p.id ?? ""))),
				};
			case "schedules.trigger":
				return {
					run: await this.schedules.trigger(stripSchedule(String(p.id ?? ""))),
				};
			case "schedules.delete":
				this.schedules.delete(stripSchedule(String(p.id ?? "")));
				return { ok: true };
			case "schedules.runs":
				return {
					items: this.schedules.runs(
						stripSchedule(String(p.id ?? "")),
						clampInt(p.limit, 25, 1, 100),
					),
				};
			case "workflows.list":
				return { items: await this.workflows.list() };
			case "workflows.save":
				return {
					workflow: await this.workflows.save(
						String(p.name ?? ""),
						String(p.code ?? ""),
					),
				};
			case "workflows.run": {
				const c = callerIdent(caller, this.registry);
				return {
					run: await this.workflows.run(
						String(p.name ?? ""),
						isRecord(p.args) ? p.args : {},
						{ triggeredBy: c.id },
					),
				};
			}
			case "workflows.runs":
				return {
					items: this.workflows.runs(
						typeof p.name === "string" && p.name ? p.name : undefined,
						clampInt(p.limit, 25, 1, 100),
					),
				};
			case "hitl.list":
				return {
					items: this.hitl.list({
						...(typeof p.status === "string"
							? { status: p.status as HitlStatus }
							: {}),
						...(typeof p.agentId === "string" ? { agentId: p.agentId } : {}),
						...(typeof p.limit === "number" ? { limit: p.limit } : {}),
					}),
				};
			case "hitl.get": {
				const h = this.hitl.get(String(p.id ?? ""));
				if (!h) throw new RpcError("not_found", `No HITL request ${p.id}.`);
				return { request: h };
			}
			case "guardrails.list":
				return { rules: this.guardrails.list() };
			case "guardrails.add": {
				if (caller.principal.kind === "agent") {
					throw new RpcError(
						"forbidden",
						"Agents cannot modify command guardrails.",
					);
				}
				return {
					rule: this.guardrails.add({
						pattern: String(p.pattern ?? ""),
						match:
							p.match === "contains" || p.match === "regex"
								? p.match
								: "prefix",
						action:
							p.action === "deny" || p.action === "allow"
								? p.action
								: "confirm",
						reason: typeof p.reason === "string" ? p.reason : null,
					}),
				};
			}
			case "guardrails.remove": {
				if (caller.principal.kind === "agent") {
					throw new RpcError(
						"forbidden",
						"Agents cannot modify command guardrails.",
					);
				}
				return { removed: this.guardrails.remove(String(p.id ?? "")) };
			}
		}
	}

	private async respondHitlFromApp(
		user: { login: string; name?: string },
		p: Record<string, unknown>,
	): Promise<{ request: HitlRequestInfo }> {
		const id = String(p.id ?? "").trim();
		const cur = this.hitl.get(id);
		if (!cur) throw new RpcError("not_found", `No HITL request ${id}.`);
		const dismiss = p.dismiss === true;
		const choiceIds = Array.isArray(p.choiceIds)
			? p.choiceIds.map(String).filter(Boolean)
			: undefined;
		const text = typeof p.text === "string" ? p.text.trim() : "";
		if (!dismiss && !text && !choiceIds?.length) {
			throw new RpcError("bad_request", "Answer requires choiceIds or text.");
		}
		const answer: HitlAnswer | null = dismiss
			? null
			: {
					...(choiceIds?.length ? { choiceIds } : {}),
					...(text ? { text: text.slice(0, 8000) } : {}),
				};
		const resolved = this.hitl.resolve(
			id,
			dismiss ? "dismissed" : "answered",
			answer,
		);
		this.clearAskedIfDone(resolved.agentId);
		const replyParts: string[] = [];
		if (dismiss) replyParts.push("Dismissed by operator.");
		else {
			if (choiceIds?.length && cur.payload.kind === "choices") {
				const labels = choiceIds.map((cid) =>
					cur.payload.kind === "choices"
						? (cur.payload.options.find((o) => o.id === cid)?.label ?? cid)
						: cid,
				);
				replyParts.push(
					`Selected: ${labels.join(", ")} (${choiceIds.join(", ")})`,
				);
			}
			if (text) replyParts.push(text);
		}
		const sender = this.registry.user(
			user.login,
			this.machine,
			true,
			user.name,
		);
		await this.mailbox.send(sender, {
			to: `agent:${resolved.agentId}`,
			body: replyParts.join("\n\n") || "Answered.",
			priority: "normal",
			replyTo: resolved.messageId,
			expectReply: false,
		});
		return { request: resolved };
	}

	async releaseHitlSecretFromApp(
		principal: Principal,
		id: string,
		value: string,
	): Promise<{
		request: HitlRequestInfo;
		path: string;
		expiresAt: number;
	}> {
		if (principal.kind !== "human") {
			throw new RpcError(
				"forbidden",
				"Only the human operator may release secrets.",
			);
		}
		const cur = this.hitl.get(id.trim());
		if (!cur) throw new RpcError("not_found", `No HITL request ${id}.`);
		if (cur.payload.kind !== "secret") {
			throw new RpcError(
				"bad_request",
				`HITL request ${cur.id} is not a secret request.`,
			);
		}
		const ttlSec = cur.payload.ttlSec ?? 300;
		const { path, expiresAt } = await this.hitl.releaseSecretToFile(
			cur.payload.name,
			value,
			ttlSec,
		);
		const resolved = this.hitl.resolve(cur.id, "answered", {
			secretReleased: {
				name: cur.payload.name,
				path,
				envVar: cur.payload.envVar ?? null,
				expiresAt,
			},
		});
		this.clearAskedIfDone(resolved.agentId);
		const sender = this.registry.user(
			principal.login,
			this.machine,
			true,
			principal.name,
		);
		const envHint = cur.payload.envVar
			? ` Export into ${cur.payload.envVar} if needed.`
			: "";
		await this.mailbox.send(sender, {
			to: `agent:${resolved.agentId}`,
			body: `Secret "${cur.payload.name}" released to 0600 file: ${path} (expires in ${ttlSec}s). Read directly from that path; do not echo its contents.${envHint}`,
			priority: "normal",
			replyTo: resolved.messageId,
			expectReply: false,
		});
		return { request: resolved, path, expiresAt };
	}

	private clearAskedIfDone(agentId: string) {
		if (this.hitl.latestPendingForAgent(agentId)) return;
		if (this.registry.needsYou(agentId)?.reason === "asked") {
			this.registry.setNeedsYou(agentId, null);
		}
	}

	private async manageLanesFromApp(
		user: { login: string },
		p: Record<string, unknown>,
	) {
		const caller = { id: `user:${user.login}`, name: user.login };
		const action = String(p.action ?? "");
		switch (action) {
			case "create":
				return this.lanes.create(
					{
						slug: stripLane(String(p.slug ?? "")),
						title: String(p.title ?? ""),
						...(p.goal !== undefined
							? { goal: p.goal === null ? null : String(p.goal) }
							: {}),
						...(p.roomSlug !== undefined
							? {
									roomSlug:
										p.roomSlug === null ? null : stripRoom(String(p.roomSlug)),
								}
							: {}),
						...(Array.isArray(p.tasks) ? { tasks: asTaskInputs(p.tasks) } : {}),
					} satisfies LaneCreateParams,
					caller,
				);
			case "add_tasks":
				return this.lanes.addTasks(
					stripLane(String(p.slug ?? "")),
					asTaskInputs(p.tasks),
				);
			case "claim":
				return {
					task: this.lanes.claim(stripLane(String(p.slug ?? "")), caller, {
						...(typeof p.leaseSec === "number" ? { leaseSec: p.leaseSec } : {}),
					}),
				};
			case "heartbeat":
				return {
					task: this.lanes.heartbeat(
						String(p.taskId ?? ""),
						null,
						typeof p.leaseSec === "number" ? p.leaseSec : undefined,
					),
				};
			case "complete":
				return {
					task: this.lanes.complete(
						String(p.taskId ?? ""),
						null,
						typeof p.result === "string" ? p.result : null,
					),
				};
			case "fail":
				return {
					task: this.lanes.fail(
						String(p.taskId ?? ""),
						null,
						typeof p.error === "string" ? p.error : null,
					),
				};
			case "requeue":
				return { task: this.lanes.requeue(String(p.taskId ?? "")) };
			case "cancel":
				return { task: this.lanes.cancel(String(p.taskId ?? "")) };
			default:
				throw new RpcError("bad_request", `Unknown lane action "${action}".`);
		}
	}

	private async manageSchedulesFromApp(
		user: { login: string },
		p: Record<string, unknown>,
	) {
		const caller = { id: `user:${user.login}` };
		const action = String(p.action ?? "");
		switch (action) {
			case "create":
				return {
					schedule: this.schedules.create(
						{
							name: String(p.name ?? ""),
							kind: p.kind === "heartbeat" ? "heartbeat" : "cron",
							...(p.expr !== undefined
								? { expr: p.expr === null ? null : String(p.expr) }
								: {}),
							...(typeof p.intervalSec === "number"
								? { intervalSec: p.intervalSec }
								: {}),
							target: String(p.target ?? ""),
							prompt: String(p.prompt ?? ""),
							...(typeof p.skipIfBusy === "boolean"
								? { skipIfBusy: p.skipIfBusy }
								: {}),
						} satisfies ScheduleCreateParams,
						caller,
					),
				};
			case "update":
				return {
					schedule: this.schedules.update(
						stripSchedule(String(p.id ?? "")),
						asSchedulePatch(p),
					),
				};
			case "pause":
				return {
					schedule: this.schedules.pause(stripSchedule(String(p.id ?? ""))),
				};
			case "resume":
				return {
					schedule: this.schedules.resume(stripSchedule(String(p.id ?? ""))),
				};
			case "trigger":
				return {
					run: await this.schedules.trigger(stripSchedule(String(p.id ?? ""))),
				};
			case "delete":
				this.schedules.delete(stripSchedule(String(p.id ?? "")));
				return { ok: true };
			default:
				throw new RpcError(
					"bad_request",
					`Unknown schedule action "${action}".`,
				);
		}
	}

	private async manageWorkflowsFromApp(
		user: { login: string },
		p: Record<string, unknown>,
	): Promise<{ workflow?: WorkflowInfo; run?: WorkflowRunInfo }> {
		if (p.action === "save") {
			return {
				workflow: await this.workflows.save(
					String(p.name ?? ""),
					String(p.code ?? ""),
				),
			};
		}
		return {
			run: await this.workflows.run(
				String(p.name ?? ""),
				isRecord(p.args) ? p.args : {},
				{ triggeredBy: `user:${user.login}` },
			),
		};
	}

	/**
	 * `pulsar passkeys remove <id>` (socket): anyone on this machine may ask;
	 * the person confirms (Touch ID or the app's passkey) before it's removed.
	 */
	async removePasskey(
		caller: Caller,
		id: string,
		pid?: number,
	): Promise<boolean> {
		const p = caller.principal;
		authorize(p, "passkeys.remove");
		const key = this.approvals.passkeys.list().find((k) => k.id === id);
		if (!key)
			throw new RpcError("not_found", `no passkey ${id} on this machine`);
		const proof = await this.presence.confirm(caller, {
			op: "passkeys.remove",
			text: `remove passkey '${key.label}' (${id.slice(0, 8)})`,
			target: id,
			command: "pulsar passkeys remove",
			...(pid ? { pid } : {}),
		});
		return this.approvals.removePasskey(p, id, proof);
	}

	/** Only parents need to be advertised. Their home resolves the full child ID. */
	private remoteStopAddress(id: string): string | undefined {
		const address = splitAddress(id);
		if (!address || address.machineId === this.machineId) return;
		const parent = splitSubagentId(id)?.parentId;
		const owner =
			this.registry.find(id) ?? (parent && this.registry.find(parent));
		return owner && isRemote(owner) ? id : undefined;
	}

	/**
	 * Stop: interrupts an agent's current turn. The one entry point for every
	 * transport (socket `stop`, `POST /agents/:id/stop`, and federation, which
	 * passes the forwarding user's principal); it authorizes `stop` itself.
	 */
	async stopAgent(
		principal: Principal,
		agentId: string,
		assertion?: unknown,
	): Promise<StopResult> {
		// An agent on another machine: its home node verifies a passkey
		// assertion for this Stop (relayed ceremony), then stops it.
		const remote = this.remoteStopAddress(agentId);
		if (remote && this.registry.pool)
			return (await this.registry.pool.stopAgent(
				remote,
				principal,
				assertion,
			)) as StopResult;
		// An id, or the exact name of one live agent (the CLI takes names).
		const address = splitAddress(agentId);
		let id = address?.machineId === this.machineId ? address.localId : agentId;
		if (!this.registry.find(id)) {
			const named = this.registry.live().filter((a) => a.name === agentId);
			if (named.length > 1)
				throw new RpcError(
					"ambiguous",
					`${named.length} agents are named ${agentId}; use the id`,
				);
			if (named[0]) id = named[0].id;
		}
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

	/** Request options for stopping an agent on another machine (its home node's challenge). */
	async stopOptions(principal: Principal, agentId: string): Promise<unknown> {
		const remote = this.remoteStopAddress(agentId);
		if (!remote || !this.registry.pool)
			throw new RpcError(
				"bad_request",
				"a local agent's Stop uses your passkey session; no options needed",
			);
		return this.registry.pool.stopOptions(remote, principal);
	}

	/**
	 * `transcript.read {agent, cursor?, follow?}`: one history page. With
	 * `follow`, live events also stream to the caller as `transcript` frames
	 * (`{agent, events}`) until it closes. Subscribing happens before the page
	 * is read, so nothing falls between them (overlap replaces by id).
	 */
	private async acpInteractionChild(
		caller: Caller,
		sessionId: unknown,
	): Promise<Agent | undefined> {
		if (sessionId === undefined) return;
		const parent = this.registry.self(caller);
		if (
			parent.meta.acp !== "1" ||
			caller !== this.sessions.extensionFor(parent.id) ||
			typeof sessionId !== "string" ||
			!sessionId ||
			sessionId === parent.sessionId ||
			sessionId.length > 512
		)
			throw new RpcError(
				"forbidden",
				"the ACP child is not owned by this connection",
			);
		const child = await this.subagents.acpChildForSession(parent, sessionId);
		if (
			!child ||
			caller.closed.aborted ||
			caller !== this.sessions.extensionFor(parent.id)
		)
			throw new RpcError(
				"forbidden",
				"the ACP child is not owned by this connection",
			);
		return child;
	}

	/**
	 * The agent `inspect_agent` names: an id or pool address as given (the
	 * read itself says when there is none), or a name anywhere in the pool,
	 * falling back to recently gone or saved sessions.
	 */
	private resolveInspected(ref: string, as: Principal): string | undefined {
		const name = ref.trim();
		if (!name) throw new RpcError("bad_request", "name an agent to inspect");
		if (name.includes(":") || name === OPERATOR_ID) return name;
		const id = agentIdOf(as);
		const sender = (id && this.registry.get(id)) || this.registry.operator();
		const found = this.registry.resolvePool(name, sender);
		if (found.length > 1)
			throw new RpcError(
				"ambiguous",
				`"${name}" names ${found.length} agents: ${found
					.slice(0, 5)
					.map((a) => a.id)
					.join(", ")}. Pass an agent id.`,
			);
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
		if (gone.length > 1)
			throw new RpcError(
				"ambiguous",
				`"${name}" names ${gone.length} recent agents: ${gone
					.slice(0, 5)
					.map((a) => a.id)
					.join(", ")}. Pass an agent id.`,
			);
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

	private async readTranscript(caller: Caller, p: Record<string, unknown>) {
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

	/**
	 * `tail`: agents joining and leaving, and messages. The operator sees
	 * every message; an agent sees only messages it sent or received.
	 */
	private tail(caller: Caller) {
		if (this.tails.has(caller) || caller.closed.aborted) return;
		this.tails.add(caller);
		const off = this.events.onAny((event, data) => {
			if (event === "agent") {
				const id = agentIdOf(caller.principal);
				const viewer = id && this.registry.get(id);
				const info = data as ServiceEvents["agent"];
				const target = this.registry.get(info.agent.id);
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

/** How often saved attachments past their week are removed. */
const ATTACHMENTS_GC_MS = 6 * 60 * 60 * 1000;

const str = (v: unknown, max: number): string | null =>
	typeof v === "string" && v.length > 0 ? v.slice(0, max) : null;

/** Validates `interaction.ask` params (from the pi/omp extension). */
function interactionRequest(p: Record<string, unknown>): InteractionRequest {
	const ref = str(p.ref, 64);
	const kind = KINDS.find((k) => k === p.kind);
	const tool = str(p.tool, 200) ?? (kind ? `ui.${kind}` : null);
	const prompt = kind === "permission" ? null : cleanPrompt(p.prompt);
	const input =
		p.input && typeof p.input === "object" && !Array.isArray(p.input)
			? (p.input as Record<string, unknown>)
			: {};
	if (
		!ref ||
		!kind ||
		!tool ||
		(kind !== "permission" && prompt?.kind !== kind)
	)
		throw new RpcError(
			"bad_request",
			"interaction.ask needs ref, kind, and a prompt of that kind",
		);
	if (JSON.stringify(input).length > 256 * 1024)
		throw new RpcError("bad_request", "input is too large");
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

/** Validates `approval.request` params (the hook's stdin, passed through). */
function approvalRequest(p: Record<string, unknown>): ApprovalRequest {
	const sessionId = str(p.sessionId, 200);
	const tool = str(p.tool, 200);
	const input = p.input;
	if (
		!sessionId ||
		!tool ||
		!input ||
		typeof input !== "object" ||
		Array.isArray(input)
	)
		throw new RpcError(
			"bad_request",
			"approval.request needs sessionId, tool and an input object",
		);
	return {
		sessionId,
		promptId: str(p.promptId, 200),
		tool,
		input: input as Record<string, unknown>,
		suggestions: Array.isArray(p.suggestions) ? p.suggestions.slice(0, 20) : [],
		cwd: str(p.cwd, 4096),
		transcriptPath: str(p.transcriptPath, 4096),
		hookTimeoutS:
			Number.isInteger(p.hookTimeoutS) && Number(p.hookTimeoutS) > 0
				? Number(p.hookTimeoutS)
				: null,
		...(Number.isFinite(p.elapsedMs) && Number(p.elapsedMs) > 0
			? { elapsedMs: Number(p.elapsedMs) }
			: {}),
	};
}

const stripLane = (s: string) => (s.startsWith("lane:") ? s.slice(5) : s);
const stripRoom = (s: string) => (s.startsWith("room:") ? s.slice(5) : s);
const stripSchedule = (s: string) =>
	s.startsWith("schedule:") ? s.slice(9) : s;

function isRecord(v: unknown): v is Record<string, unknown> {
	return !!v && typeof v === "object" && !Array.isArray(v);
}

function callerIdent(
	caller: Caller,
	registry: Registry,
): { id: string; name: string } {
	if (caller.principal.kind === "agent") {
		const self = registry.self(caller);
		return { id: self.id, name: self.name };
	}
	if (caller.principal.kind === "human") {
		return {
			id: `user:${caller.principal.login}`,
			name: caller.principal.login,
		};
	}
	const op = registry.operator();
	return { id: op.id, name: op.name };
}

function asTaskInputs(raw: unknown): LaneTaskInput[] {
	if (!Array.isArray(raw))
		throw new RpcError("bad_request", "tasks must be an array.");
	return raw.map((item) => {
		if (!isRecord(item))
			throw new RpcError("bad_request", "each task must be an object.");
		return {
			...(typeof item.id === "string" && item.id ? { id: item.id } : {}),
			title: String(item.title ?? ""),
			...(typeof item.description === "string" || item.description === null
				? { description: item.description }
				: {}),
			...(typeof item.priority === "number" ? { priority: item.priority } : {}),
			...(Array.isArray(item.deps) ? { deps: item.deps.map(String) } : {}),
			...(Array.isArray(item.files) ? { files: item.files.map(String) } : {}),
			...(typeof item.maxAttempts === "number"
				? { maxAttempts: item.maxAttempts }
				: {}),
		};
	});
}

function asSchedulePatch(p: Record<string, unknown>): ScheduleUpdateParams {
	return {
		...(typeof p.name === "string" ? { name: p.name } : {}),
		...(p.expr !== undefined
			? { expr: p.expr === null ? null : String(p.expr) }
			: {}),
		...(typeof p.intervalSec === "number"
			? { intervalSec: p.intervalSec }
			: {}),
		...(typeof p.target === "string" ? { target: p.target } : {}),
		...(typeof p.prompt === "string" ? { prompt: p.prompt } : {}),
		...(typeof p.skipIfBusy === "boolean" ? { skipIfBusy: p.skipIfBusy } : {}),
	};
}
