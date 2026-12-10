import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
	closeSync,
	fstatSync,
	mkdirSync,
	openSync,
	renameSync,
	writeFileSync,
	writeSync,
} from "node:fs";
import { link, lstat, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { Readable, Writable } from "node:stream";
import {
	PROTOCOL_VERSION as ACP_PROTOCOL_VERSION,
	type AgentCapabilities,
	ClientApp,
	type ClientConnection,
	type ContentBlock,
	type CreateElicitationRequest,
	type CreateElicitationResponse,
	type InitializeResponse,
	type LoadSessionResponse,
	type McpServerStdio,
	type NewSessionResponse,
	ndJsonStream,
	type RequestPermissionRequest,
	type RequestPermissionResponse,
	type SessionUpdate,
	type Stream,
} from "@agentclientprotocol/sdk";
import { DaemonClient } from "../client.ts";
import { gitInfoAsync } from "../git.ts";
import type { InterruptResult, LaunchSettings } from "../http/wire.ts";
import { ensureDir, stateDir } from "../paths.ts";
import { parsePush } from "../push-frame.ts";
import { RpcError } from "../rpc.ts";
import type {
	InteractionRequest,
	InteractionResult,
} from "../service/approvals.ts";
import { autoTags, envTags } from "../tags.ts";
import { acpImageDirectory } from "../transcripts/acp-images.ts";
import type { TranscriptEvent } from "../transcripts/types.ts";
import {
	PROTOCOL_VERSION,
	type PublicAgent,
	type Registration,
} from "../types.ts";
import type { UploadedImage } from "../upload-images.ts";
import { AcpUsageWriter, loadAcpUsage } from "../usage/acp.ts";
import { acpTurnUsage, supportsAcpTurnUsage } from "../usage/acp-turn.ts";
import { VibeAcpUsage } from "../usage/acp-vibe.ts";
import { VERSION } from "../version.ts";
import { killTree, platformCommandAsync } from "../win-command.ts";
import {
	AcpAddressedChildren,
	OPENCODE_CHILD_UPDATES,
} from "./acp-addressed-children.ts";
import { readAcpChildren } from "./acp-child-index.ts";
import type { AcpChildReplay } from "./acp-child-replay.ts";
import { AcpChildren } from "./acp-children.ts";
import { AcpCommandCatalog } from "./acp-commands.ts";
import { acpMessageChunk, acpTranscriptUpdate } from "./acp-content.ts";
import {
	type AcpSelectorCommand,
	AcpSessionControls,
	isAcpSelectorCommand,
} from "./acp-controls.ts";
import {
	diracTaskJournal,
	diracWhisperReceipt,
	diracWhisperText,
} from "./acp-dirac-steering.ts";
import { ACP_IDENTITY_ENV, ACP_UNSCOPED_SHELL } from "./acp-identity.ts";
import { type AcpMediaRef, AcpMediaWriter } from "./acp-media.ts";
import {
	antigravityPermissionChild,
	codexAcpPlan,
	permissionArguments,
} from "./acp-permission.ts";
import { PI_ACP_STEERING, PiAcpSteering } from "./acp-pi-steering.ts";
import { AcpPlans, isPlanUpdate, planKey } from "./acp-plan.ts";
import { acpPrompt } from "./acp-prompt.ts";
import { antigravityQuestion, elicitationQuestions } from "./acp-questions.ts";
import { QwenSteeringInput } from "./acp-qwen-steering.ts";
import {
	AcpCompactions,
	conversationTitle,
	isCompactionUpdate,
} from "./acp-session-info.ts";
import { AcpTurnStop } from "./acp-stop.ts";
import { normalizeAcpToolMedia } from "./acp-tool-media.ts";
import { AcpToolResults, acpToolMedia } from "./acp-tool-results.ts";
import { ACP_TOOL_KEY, AcpToolScopes } from "./acp-tool-scope.ts";
import {
	acpChildrenIndexPath,
	acpTranscriptPath,
	acpUsagePath,
} from "./acp-transcript.ts";
import { applyVibeChild } from "./acp-vibe-children.ts";
import {
	VIBE_CHILD_HISTORY,
	VIBE_CHILD_RESTORE_METHOD,
	VIBE_STEER_CAPABILITY,
	VIBE_STEER_METHOD,
	vibeSteeringCommand,
} from "./acp-vibe-steering.ts";
import {
	childEditDirectory,
	namespacedChild,
} from "./antigravity-child-edits.ts";
import { antigravitySkillPrompt } from "./antigravity-commands.ts";
import {
	confirmedToolMedia,
	recoverAntigravityToolMedia,
} from "./antigravity-tool-media.ts";
import { codewhaleMcpConfig } from "./codewhale-mcp.ts";
import { KiloEvents } from "./kilo-events.ts";
import { prepareKiloPlugin } from "./kilo-plugin.ts";
import { kiloLineage } from "./kilo-tool-scope.ts";
import type { KimiKapAgent } from "./kimi-kap-agent.ts";
import { OPENCODE_SESSION_ID } from "./opencode-ident.ts";
import { QwenToolScopes } from "./qwen-tool-scope.ts";

export interface AcpBridgeOptions {
	onAuthenticationRequired?: () => Promise<void>;
	command: string[];
	env?: Readonly<Record<string, string>>;
	harness: string;
	cwd: string;
	name?: string;
	sessionId?: string;
	initialPrompt?: string;
	settings?: LaunchSettings;
}

const SETUP_TIMEOUT_MS = 30_000;
const PERMISSION_TIMEOUT_MS = 120_000;
const MAX_QUEUE = 64;
const MAX_RECEIPTS = MAX_QUEUE * 4;
const MAX_PROMPT_BYTES = 256 * 1024;
const MAX_OUTPUT_BACKLOG = 256 * 1024;
const MAX_SETUP_NOTIFICATION_BYTES = 1024 * 1024;
const MAX_REPLAY_ARCHIVE_BYTES = 16 * 1024 * 1024;
const REPLAY_NOTICE_BYTES = 1024;
const MAX_PERMISSION_REQUESTS = 16;
const MAX_TEXT = 64 * 1024;
const TRANSCRIPT_UPDATE_MS = 250;
const DETACHED_QUIET_MS = 30_000;

type ReceiptUpdate = {
	method: "ack" | "nack" | "msg.nack" | "acp.pi.steer" | "acp.steer";
	params: unknown;
};

type Prompt = {
	text: string;
	images?: UploadedImage[];
	verifiedImages?: ContentBlock[];
	providerText?: string;
	messageId?: string;
	command?: true;
	urgent?: true;
};

function versionAtLeast(actual: string | undefined, minimum: number[]) {
	const parts = actual
		?.match(/^(\d+)\.(\d+)\.(\d+)$/)
		?.slice(1)
		.map(Number);
	if (!parts) return false;
	const difference = parts.findIndex((part, index) => part !== minimum[index]);
	return difference === -1 || parts[difference]! > minimum[difference]!;
}

type AcpSteeringProtocol = "host-owned" | "omp" | "goose" | "vibe";

function acpSteeringProtocol(
	initialized: InitializeResponse,
): AcpSteeringProtocol | undefined {
	const info = initialized.agentInfo;
	if (
		info?.name === "@mistralai/mistral-vibe" &&
		info.version === "3.1.5" &&
		initialized._meta?.[VIBE_STEER_CAPABILITY] === true
	)
		return "vibe";
	if (info?.name === "goose" && versionAtLeast(info.version, [1, 61, 1]))
		return "goose";
	const steering = initialized._meta?.steering as
		| { supported?: unknown }
		| undefined;
	if (steering?.supported !== true) return undefined;
	if (info?.name === "omp" && versionAtLeast(info.version, [19, 1, 1]))
		return "omp";
	// The general capability also exists in releases that start a detached
	// turn when steering races with completion. Require a verified version.
	const minimum =
		info?.name === "@agentclientprotocol/codex-acp"
			? [2, 12, 0]
			: info?.name === "@agentclientprotocol/claude-agent-acp"
				? [0, 110, 0]
				: info?.name === "OpenCode"
					? [2, 3, 0]
					: undefined;
	if (minimum && versionAtLeast(info?.version, minimum)) return "host-owned";
}

/** Standard ACP errors that explicitly refuse a prompt before a turn starts. */
function refusedPrompt(error: unknown, sessionId: string) {
	if (!error || typeof error !== "object") return false;
	const { code, data } = error as {
		code?: number;
		data?: { sessionId?: unknown };
	};
	return (
		[-32700, -32600, -32601, -32602, -32000].includes(code ?? 0) ||
		(code === -32002 && data?.sessionId === sessionId)
	);
}

/** Goose rejects a stale run before queuing the message. */
function gooseRunRejected(error: unknown, run: string) {
	if (!error || typeof error !== "object") return false;
	const { code, data } = error as { code?: unknown; data?: unknown };
	if (code !== -32602) return false;
	if (data === "no active run to steer") return true;
	if (!data || typeof data !== "object") return false;
	const { expectedRunId, actualRunId } = data as Record<string, unknown>;
	return (
		expectedRunId === run &&
		typeof actualRunId === "string" &&
		actualRunId !== run
	);
}

type ChildEditLocation = {
	child: string;
	call: string;
	offset: number;
	length: number;
};
function indexChildEdit(archive: string, location: ChildEditLocation) {
	// The parent archive is authoritative. An unavailable optional index must
	// not prevent replay publication or registration of a healthy session.
	try {
		const dir = childEditDirectory(archive, location.child);
		mkdirSync(dir, { recursive: true, mode: 0o700 });
		const temp = join(dir, `${randomUUID()}.tmp`);
		writeFileSync(temp, `${location.offset}:${location.length}`, {
			mode: 0o600,
			flag: "wx",
		});
		renameSync(temp, join(dir, location.call));
	} catch (error) {
		console.error("ACP child edit index unavailable", error);
	}
}

type RootReplay = {
	childEditLocations?: ChildEditLocation[];
	media: AcpMediaWriter;
	published?: boolean;
	path: string;
	fd: number;
	bytes: number;
	partial: boolean;
	partialChildren?: boolean;
	full: boolean;
	error?: Error;
	tools: AcpToolResults;
};

type Turn = {
	stop?: AcpTurnStop;
	replay?: RootReplay;
	confirmLaunch?: boolean;
	prompt?: Prompt;
	promptRecorded?: true;
	providerPromptInFlight?: boolean;
	gooseRunId?: string;
	childSessionId?: string;
	cancelled: boolean;
	delivered: boolean;
	printed: boolean;
	permissions: Map<string, () => void>;
	permissionScope?: symbol;
	block?: {
		id: string;
		messageId?: string | null;
		kind: "text" | "thinking" | "user";
		text: string;
		lastWrite: number;
		written: number;
		attachments?: AcpMediaRef[];
	};
};

class Bridge {
	private readonly daemon = new DaemonClient();
	private readonly controls = new AcpSessionControls();
	private readonly commands: AcpCommandCatalog;
	private readonly plans = new AcpPlans();
	private readonly compactions = new AcpCompactions();
	private readonly partialSetup = new Set<string>();
	private readonly tools = new AcpToolResults(MAX_TEXT);
	private readonly setupUpdates: Array<{
		sessionId: string;
		update: SessionUpdate;
		plan?: { key: string; bytes: number };
	}> = [];
	// Provider replay and session metadata arrive on the same stream. Keep
	// separate limits so a long transcript cannot displace the controls.
	private readonly setupBudget = {
		history: { count: 0, bytes: 0 },
		metadata: { count: 0, bytes: 0 },
		plans: { count: 0, bytes: 0 },
	};
	private rootReplay?: Turn & { replay: RootReplay };
	private readingRootReplay = false;
	private switchingConfig = false;
	private usageObserved = false;
	private providerTurnUsage = false;
	private vibeUsage?: VibeAcpUsage;
	private vibeChildren?: AcpChildReplay;
	private readonly usageTurns: Array<{
		id: string;
		at: number;
		usage: NonNullable<ReturnType<typeof acpTurnUsage>>;
	}> = [];
	private sendingUsage?: Promise<void>;
	private usageConnectionReady = false;
	private conversationTitle: string | undefined;
	private usageWriter?: AcpUsageWriter;
	private readonly options: AcpBridgeOptions;
	private readonly identityPath: string;
	private readonly queue: Prompt[] = [];
	private readonly received = new Set<string>();
	private readonly receipts = new Map<string, ReceiptUpdate>();
	private readonly app: ClientApp;
	private readonly flushingReceipts = new Set<string>();
	private terminalOutput = true;
	private connection?: ClientConnection;
	private sessionId?: string;
	private transcript?: number;
	private turn?: Turn;
	private children?: AcpChildren;
	private media?: AcpMediaWriter;
	private bufferedMediaBytes = 0;
	private readonly pendingToolMedia = new Map<string, TranscriptEvent>();
	private nativeMediaFlush?: Promise<void>;
	private readonly childInteractions = new Map<string, Turn>();
	private detachedActivity?: "usage-settled" | "quiet";
	private detachedTimeout?: ReturnType<typeof setTimeout>;
	private detachedSettled = false;
	private draining?: Promise<void>;
	private steering?: Promise<void>;
	private steeringProtocol?: AcpSteeringProtocol;
	private antigravityPromptSteering = false;
	private diracSteering = false;
	private diracInput?: {
		turn: Turn;
		prompt: Prompt;
		sent: Map<string, "injected" | "later">;
		checks: number;
		journal: string;
		deadline?: ReturnType<typeof setTimeout>;
		timer?: ReturnType<typeof setTimeout>;
		checking?: Promise<void>;
	};
	private qwenSteering = false;
	private qwenInput?: { item: QwenSteeringInput; prompt: Prompt; turn: Turn };
	private reconnect?: ReturnType<typeof setTimeout>;
	private retryMs = 500;
	private stopping = false;
	private ready = false;
	private gooseDelegates?: import("./goose-delegates.ts").GooseDelegates;
	private addressedChildren?: AcpAddressedChildren;
	private finishStartup!: () => void;
	private readonly startupFinished = new Promise<void>((resolve) => {
		this.finishStartup = resolve;
	});
	private startupConfig = false;
	private firstPrompt = true;
	private capabilities?: AgentCapabilities;
	private registration?: Registration;
	private ownsSession = false;

	private readonly toolScopes?: AcpToolScopes;
	private readonly kiloEvents?: KiloEvents;
	private qwenScopes?: QwenToolScopes;
	private readonly piSteering?: PiAcpSteering;
	private readonly kap?: KimiKapAgent;
	private readonly steerOwner?: string;

	constructor(
		options: AcpBridgeOptions,
		identityPath: string,
		toolScopes?: AcpToolScopes,
		piSteering?: PiAcpSteering,
		kap?: KimiKapAgent,
		kiloEvents?: KiloEvents,
		qwenScopes?: QwenToolScopes,
	) {
		this.qwenScopes = qwenScopes;
		this.kap = kap;
		if (kap) {
			this.detachedActivity = "quiet";
			kap.onRootIdle = () => {
				if (this.turn && !this.turn.prompt) this.settleDetached(this.turn);
			};
		}
		this.kiloEvents = kiloEvents;
		if (kiloEvents) {
			kiloEvents.onStatus = (parent, id, status, title) =>
				this.kiloChildStatus(parent, id, status, title);
			kiloEvents.deliveryEcho = (id, text) => this.kiloDeliveryEcho(id, text);
		}
		this.piSteering = piSteering;
		if (piSteering || options.harness === "dirac")
			this.steerOwner = `${process.pid}.${randomUUID()}`;
		if (piSteering)
			piSteering.onChange = () => {
				this.refreshCapabilities();
				this.drainQueue();
			};
		this.options = options;
		this.toolScopes = toolScopes;
		this.identityPath = identityPath;
		this.commands = new AcpCommandCatalog({
			harness: options.harness,
			cwd: options.cwd,
			home: options.env?.HOME,
		});
		this.app = new ClientApp()
			.onNotification(
				"opencode/session/child_update",
				(raw: unknown) => raw,
				({ params }) => {
					if (
						this.options.harness === "opencode" &&
						this.ready &&
						!this.stopping
					)
						this.addressedChildren?.observe(params);
				},
			)
			.onRequest("session/request_permission", ({ params: request, signal }) =>
				this.permission(request, signal),
			)
			.onRequest("elicitation/create", ({ params: request, signal }) =>
				this.elicitation(request, signal),
			)
			.onNotification(
				"session/update",
				({ params: { sessionId, update: incoming } }) => {
					if (this.stopping) return;
					const update = normalizeAcpToolMedia(incoming);
					if (!this.ready) {
						if (
							this.startupConfig &&
							sessionId === this.sessionId &&
							update.sessionUpdate === "config_option_update"
						) {
							this.controls.update(update);
							return;
						}
						this.bufferSetupUpdate(sessionId, update);
						return;
					}
					if (
						sessionId === this.sessionId ||
						this.children?.announced(sessionId)
					)
						this.toolScopes?.observe(sessionId, update);
					if (
						this.gooseDelegates &&
						(sessionId === this.sessionId ||
							this.children?.announced(sessionId))
					)
						void this.gooseDelegates.observe(sessionId, update);
					if (this.addressedChildren?.directUpdate(sessionId, update)) return;
					if (this.childUpdate(sessionId, update)) return;
					if (sessionId === this.sessionId) this.sessionUpdate(update);
				},
			);
		if (options.harness === "dirac")
			this.app.onNotification(
				"dev.dirac/steering_status",
				(raw: unknown) => raw,
				({ params }) => {
					const p = params as {
						sessionId?: unknown;
						status?: unknown;
						steeringMessageId?: unknown;
					} | null;
					const input = this.diracInput;
					if (
						!input ||
						p?.sessionId !== this.sessionId ||
						p?.status !== "sent" ||
						typeof p.steeringMessageId !== "string" ||
						!/^\d{1,20}-\d{1,12}$/.test(p.steeringMessageId) ||
						input.sent.size >= 32
					)
						return;
					if (!input.sent.has(p.steeringMessageId))
						input.sent.set(
							p.steeringMessageId,
							this.turn === input.turn ? "injected" : "later",
						);
					this.checkDiracWhisper();
				},
			);
		if (options.harness === "qwen")
			this.app.onRequest(
				"craft/drainMidTurnQueue",
				(params: unknown) => params,
				({ params }) => {
					const active = this.qwenInput;
					const turn = this.turn;
					if (
						!active ||
						active.turn !== turn ||
						!turn.providerPromptInFlight ||
						turn.cancelled ||
						this.stopping
					)
						return { items: [] };
					const reply = active.item.drain(params);
					if (reply.items.length) {
						this.recordTurnPrompt(turn);
						this.writeBlock(turn);
						turn.block = undefined;
						// Qwen took this input. The journal separately proves delivery.
						this.recordPrompt(active.prompt);
					}
					return reply;
				},
			);

		this.daemon.on("control", (data) => {
			const { requestId, ...request } = data as {
				requestId: string;
				kind?: string;
				line?: string;
				mode?: string;
			};
			void this.control(request).then(
				(result) => this.notify("control_result", { requestId, ...result }),
				(error) =>
					this.notify("control_result", {
						requestId,
						result: "failed",
						detail: String(error),
					}),
			);
		});
		this.daemon.on("push", (data) => {
			const { message, text, images } = data as {
				images?: UploadedImage[];
				message?: { id?: string; priority?: string };
				text?: string;
			};
			const messageId = message?.id;
			if (typeof messageId !== "string" || typeof text !== "string") return;
			// FYI messages belong to the inbox and must never start a provider turn.
			if (message?.priority === "fyi") return;
			if (this.received.has(messageId)) return;
			if (this.receipts.has(messageId)) {
				void this.flushReceipt(messageId);
				return;
			}
			this.enqueue({
				text,
				...(this.capabilities?.promptCapabilities?.image && images?.length
					? { images }
					: {}),
				messageId,
				...(message?.priority === "urgent" ? { urgent: true } : {}),
			});
		});
		this.daemon.on("wake", (data) => {
			const { requestId, sessionId, messageId, text, images, urgent } =
				data as {
					requestId: string;
					sessionId: string;
					messageId: string;
					text: string;
					images?: UploadedImage[];
					urgent?: boolean;
				};
			const reply = (ok: boolean, uncertain = false, busy = false) =>
				this.notify("wake_result", { requestId, ok, uncertain, busy });
			if (
				this.kap &&
				this.ready &&
				!this.stopping &&
				typeof sessionId === "string" &&
				typeof text === "string" &&
				this.children?.announced(sessionId)
			) {
				const transport = this.kap;
				let started = false,
					confirmed = false;
				void acpPrompt(text, images)
					.then(async (content) => {
						started = true;
						this.notify("wake_result", { requestId, started: true });
						const outcome = await transport.child(
							sessionId,
							content,
							urgent === true,
							() => {
								confirmed = true;
								reply(true);
							},
						);
						if (outcome === "busy") {
							reply(false, false, true);
							return;
						}
						this.children?.finishPrompt(
							sessionId,
							outcome === "cancelled" ? "cancelled" : "end_turn",
						);
						if (!confirmed) reply(false, true);
					})
					.catch(() => {
						if (!confirmed) reply(false, started);
					});
				return;
			}

			if (
				this.ready &&
				!this.stopping &&
				this.addressedChildren &&
				typeof sessionId === "string" &&
				typeof text === "string"
			)
				void this.addressedChildren.prompt(
					sessionId,
					messageId,
					text,
					images,
					reply,
					() => this.notify("wake_result", { requestId, started: true }),
					{ urgent: urgent === true },
				);
			else reply(false);
		});
		this.daemon.on("interrupt", (data) => {
			const { requestId, childSessionId } = data as {
				requestId: string;
				childSessionId?: string;
			};
			void this.cancel(childSessionId).then(
				(result) =>
					this.notify("interrupt_result", {
						requestId,
						result,
						...(result === "pending" && {
							detail:
								"The provider has not confirmed that the turn was interrupted.",
						}),
					}),
				(error) =>
					this.notify("interrupt_result", {
						requestId,
						result: "unsupported",
						detail: String(error),
					}),
			);
		});
		this.daemon.onClose(() => {
			this.usageConnectionReady = false;
			this.reconnectLater();
		});
	}

	async start(
		stream: Stream | { open(app: ClientApp): ClientConnection },
		pid: number,
		stopSignal: AbortSignal,
		mcpServers: McpServerStdio[],
	) {
		const connection =
			"open" in stream ? stream.open(this.app) : this.app.connect(stream);
		this.connection = connection;
		const startup = {
			cancellationSignal: AbortSignal.any([
				stopSignal,
				AbortSignal.timeout(SETUP_TIMEOUT_MS),
			]),
			stopWaitingOnCancel: true,
		};
		const initialized = await connection.agent.request(
			"initialize",
			{
				protocolVersion: ACP_PROTOCOL_VERSION,
				clientCapabilities: {
					session: { compaction: {}, notices: {} },
					plan: {},
					elicitation: { form: {} },
					subagents: {},
					...(this.options.harness === "opencode" && {
						_meta: { [OPENCODE_CHILD_UPDATES]: true },
					}),
				},
				clientInfo: { name: "pulsar", version: VERSION },
			},
			startup,
		);
		if (initialized.protocolVersion !== ACP_PROTOCOL_VERSION)
			throw new Error(
				`Unsupported ACP protocol version ${initialized.protocolVersion}`,
			);
		this.capabilities = initialized.agentCapabilities;
		this.antigravityPromptSteering =
			this.options.harness === "antigravity" &&
			initialized.agentInfo?.name === "Antigravity ACP Server" &&
			versionAtLeast(initialized.agentInfo.version, [1, 5, 18]);
		this.steeringProtocol = this.kap
			? "host-owned"
			: acpSteeringProtocol(initialized);
		this.diracSteering =
			this.options.harness === "dirac" &&
			initialized.agentInfo?.name === "dirac" &&
			initialized.agentInfo.version === "0.6.3" &&
			initialized.agentCapabilities?._meta?.["dev.dirac/whisper"] === true &&
			initialized.agentCapabilities?._meta?.["dev.dirac/steering_status"] ===
				true;
		this.qwenSteering =
			this.options.harness === "qwen" &&
			initialized.agentInfo?.name === "qwen-code" &&
			initialized.agentInfo.version === "0.29.1";
		if (this.options.harness === "antigravity")
			this.detachedActivity = "usage-settled";
		// Vibe forwards scheduled turns and their callbacks via a live ACP
		// subscription. Its usage updates can also arrive during a turn.
		else if (
			this.options.harness === "mistral-vibe" &&
			initialized.agentInfo?.name === "@mistralai/mistral-vibe"
		)
			this.detachedActivity = "quiet";
		const session = { cwd: this.options.cwd, mcpServers };
		const requestedId = this.options.sessionId;
		const existingArchive = requestedId
			? await this.hasTranscript(
					acpTranscriptPath(this.options.harness, requestedId),
				)
			: false;
		const canResume = this.capabilities?.sessionCapabilities?.resume != null;
		// This adapter keeps loadable sessions in the current process only.
		const processLocalLoad =
			initialized.agentInfo?.name === "deepagents-acp" &&
			initialized.agentInfo.version === "0.0.1";
		const canLoad =
			this.capabilities?.loadSession === true && !processLocalLoad;
		startup.cancellationSignal.throwIfAborted();
		let state: LoadSessionResponse | undefined;
		let sessionId: unknown = requestedId;
		if (!requestedId) {
			const opened = await connection.agent.request<NewSessionResponse>(
				"session/new",
				session,
				startup,
			);
			sessionId = opened?.sessionId;
			state = opened;
		} else {
			if (!canResume && processLocalLoad)
				throw new Error(
					"This DeepAgents adapter keeps sessions in memory and cannot reopen them after restart",
				);
			if (!canResume && !canLoad)
				throw new Error(
					`${this.options.harness} does not advertise ACP session resume or load`,
				);
			// Resume can attach without replaying history. Prefer load when there
			// is no local transcript to show.
			const loads = canLoad && (!existingArchive || !canResume);
			if (loads && !existingArchive) {
				const path = acpTranscriptPath(this.options.harness, requestedId);
				await ensureDir(dirname(path));
				const staged = `${path}.${randomUUID()}.tmp`;
				this.rootReplay = {
					replay: {
						path: staged,
						media: new AcpMediaWriter(path, "replay", MAX_REPLAY_ARCHIVE_BYTES),
						fd: openSync(staged, "ax", 0o600),
						bytes: 0,
						partial: false,
						full: false,
						tools: new AcpToolResults(MAX_TEXT),
					},
					cancelled: false,
					delivered: true,
					printed: false,
					permissions: new Map(),
				};
				this.readingRootReplay = true;
			}
			try {
				state = await connection.agent.request<LoadSessionResponse>(
					loads ? "session/load" : "session/resume",
					{ ...session, sessionId: requestedId },
					startup,
				);
			} finally {
				this.readingRootReplay = false;
			}
			if (
				state &&
				typeof state === "object" &&
				"sessionId" in state &&
				state.sessionId !== requestedId
			)
				throw new Error(
					`${this.options.harness} returned a different session ID while reopening the conversation`,
				);
		}
		if (
			typeof sessionId !== "string" ||
			!sessionId ||
			sessionId.length > 200 ||
			// The registry escapes "/" as "%2F" in its local agent id.
			// Do not let an already escaped id alias another provider session.
			sessionId.includes("%2F") ||
			/\p{Cc}/u.test(sessionId)
		)
			throw new Error("ACP returned an invalid session ID");
		const path = acpTranscriptPath(this.options.harness, sessionId);
		if (!requestedId && this.options.settings)
			await this.checkArchivePaths(
				[
					path,
					acpUsagePath(path),
					acpChildrenIndexPath(path),
					acpImageDirectory(path),
				],
				sessionId,
			);
		this.sessionId = sessionId;
		if (initialized.agentInfo?.name === "pi-acp")
			this.piSteering?.bind(sessionId);

		this.controls.install(state);
		await this.configureStartup(
			connection,
			this.sessionId,
			startup.cancellationSignal,
		);

		const git = await gitInfoAsync(this.options.cwd, { lane: "user" });
		this.checkLaunchSettings();
		await ensureDir(dirname(path));
		stopSignal.throwIfAborted();
		if (!requestedId)
			this.transcript = await this.claimTranscript(
				path,
				this.sessionId,
				stopSignal,
			);
		this.media = new AcpMediaWriter(path);
		this.children = new AcpChildren(
			this.options.harness,
			this.sessionId,
			() => {
				if (!this.ready || this.stopping) return;
				this.refreshCapabilities();
				this.notify("acp.children", {});
			},
			requestedId
				? await readAcpChildren(this.options.harness, this.sessionId)
				: undefined,
			this.media,
		);
		if (
			this.options.harness === "opencode" &&
			initialized.agentInfo?.name === "OpenCode" &&
			this.capabilities?._meta?.[OPENCODE_CHILD_UPDATES] === true &&
			canResume
		)
			this.addressedChildren = new AcpAddressedChildren(
				sessionId,
				this.children,
				connection,
				this.options.cwd,
				mcpServers,
				this.steeringProtocol === "host-owned",
			);
		if (
			this.options.harness === "goose" &&
			initialized.agentInfo?.name === "goose" &&
			["1.61.0", "1.61.1"].includes(initialized.agentInfo.version)
		) {
			const { GooseDelegates } = await import("./goose-delegates.ts");
			const addressed = new AcpAddressedChildren(
				sessionId,
				this.children,
				connection,
				this.options.cwd,
				[],
				false,
				true,
			);
			this.addressedChildren = addressed;
			this.gooseDelegates = new GooseDelegates(
				sessionId,
				this.options.cwd,
				(parent, id, title) => addressed.registerResident(parent, id, title),
			);
		}
		this.providerTurnUsage = supportsAcpTurnUsage(
			this.options.harness,
			initialized.agentInfo?.name ?? "",
		);
		if (this.options.harness === "mistral-vibe") {
			this.providerTurnUsage &&= initialized.agentInfo?.version === "3.1.5";
			if (this.providerTurnUsage) this.vibeUsage = new VibeAcpUsage();
			if (
				this.providerTurnUsage &&
				initialized._meta?.[VIBE_CHILD_HISTORY] === true
			) {
				const { AcpChildReplay } = await import("./acp-child-replay.ts");
				this.vibeChildren = new AcpChildReplay(
					join(dirname(this.identityPath), "vibe-child-history.db"),
				);
				if (requestedId)
					await this.vibeChildren.index(
						"mistral-vibe",
						this.sessionId,
						stopSignal,
					);
			}
		}
		const usageSession = {
			harness: this.options.harness,
			sessionId: this.sessionId,
		};
		const previousUsage = requestedId ? await loadAcpUsage(usageSession) : null;
		this.usageObserved = !!(previousUsage?.context || previousUsage?.cost);
		this.usageWriter = new AcpUsageWriter(usageSession, () => {
			if (this.usageObserved || this.stopping) return;
			this.usageObserved = true;
			this.refreshCapabilities();
		});
		if (requestedId) this.checkLaunchSettings();
		// A disabled or unrecognized Kilo plugin cannot retain a bootstrap secret once models can run.
		const kiloScoped =
			this.options.harness === "kilo" &&
			!!this.toolScopes &&
			(await rm(join(dirname(this.identityPath), "plugin-key")).then(
				() => false,
				(e: NodeJS.ErrnoException) => e.code === "ENOENT",
			));
		if (
			kiloScoped &&
			canResume &&
			initialized.agentInfo?.name === "Kilo" &&
			initialized.agentInfo.version === "7.8.38"
		) {
			this.addressedChildren = new AcpAddressedChildren(
				sessionId,
				this.children,
				connection,
				this.options.cwd,
				mcpServers,
				false,
				true,
			);
		}
		if (this.qwenScopes) {
			if (
				initialized.agentInfo?.name === "qwen-code" &&
				versionAtLeast(initialized.agentInfo.version, [0, 29, 1])
			)
				await this.qwenScopes.bind(this.sessionId, this.children);
			else {
				await this.qwenScopes.retireBootstrap();
				this.qwenScopes.close();
				this.qwenScopes = undefined;
			}
		}
		this.registration = {
			harness: this.options.harness,
			sessionId: this.sessionId,
			pid,
			cwd: this.options.cwd,
			project: git.project,
			branch: git.branch,
			tags: [...autoTags(this.options.harness, git), ...envTags()],
			...(this.options.name ? { name: this.options.name } : {}),
			role: "extension",
			model: this.controls.model,
			meta: {
				acp: "1",
				...(this.kap && { kimiKap: "1" }),
				...(this.steerOwner &&
					(this.options.harness === "pi"
						? { acpPiOwner: this.steerOwner }
						: { acpSteerOwner: this.steerOwner })),
				acpResume: canResume || canLoad ? "1" : "0",
				...(this.toolScopes &&
				(initialized.agentInfo?.name ===
					"@agentclientprotocol/claude-agent-acp" ||
					this.antigravityPromptSteering ||
					!!this.qwenScopes ||
					(kiloScoped && initialized.agentInfo?.name === "Kilo") ||
					(!!this.addressedChildren && !this.gooseDelegates))
					? { acpToolScope: "1" }
					: {}),
				acpQuestions: "1",
				acpImage: this.capabilities?.promptCapabilities?.image ? "1" : "0",
				...this.runtimeMeta(),
			},
		};
		stopSignal.throwIfAborted();
		await this.connectDaemon();
		// The registry now owns this name, including future explicit renames.
		delete this.registration.name;
		stopSignal.throwIfAborted();
		if (requestedId) await this.openLoadedTranscript(path, stopSignal);
		const pendingPath = `${this.identityPath}.tmp`;
		await writeFile(pendingPath, JSON.stringify(this.registration), {
			mode: 0o600,
		});
		await rename(pendingPath, this.identityPath);
		this.ready = true;
		await this.kiloEvents?.bind(this.sessionId, this.children, !!requestedId);
		this.children.persist();
		this.applySetupUpdates(this.sessionId);
		if (requestedId && this.vibeChildren) {
			void connection.agent
				.request(
					VIBE_CHILD_RESTORE_METHOD,
					{ sessionId: this.sessionId },
					{ cancellationSignal: stopSignal, stopWaitingOnCancel: true },
				)
				.catch((error) => {
					if (!this.stopping)
						console.error("Could not restore Vibe child history", error);
				});
		}
		this.finishStartup();
		this.refreshCapabilities();
		void this.commands.refresh().then(() => this.refreshCapabilities());
		this.drainQueue();
		return { sessionId: this.sessionId, connection };
	}

	private async hasTranscript(path: string) {
		const info = await lstat(path).catch((error: NodeJS.ErrnoException) => {
			if (error.code === "ENOENT") return null;
			throw error;
		});
		if (info && !info.isFile()) throw new Error("Invalid ACP transcript file");
		return info !== null;
	}

	private async openLoadedTranscript(path: string, signal: AbortSignal) {
		const turn = this.rootReplay;
		if (turn) {
			const { replay } = turn;
			if (replay.error) throw replay.error;
			this.writeBlock(turn);
			if (replay.partial || replay.partialChildren)
				this.record(
					{
						role: "system",
						kind: "system",
						text: "Provider history is partial. Some entries exceeded Pulsar’s replay size limits.",
					},
					replay,
					true,
				);
			if (
				!replay.partial &&
				this.options.harness === "antigravity" &&
				this.options.sessionId
			) {
				const { restoreAntigravityReplayMedia } = await import(
					"./antigravity-replay-media.ts"
				);
				await restoreAntigravityReplayMedia(
					this.options.sessionId,
					replay.path,
					replay.bytes,
					MAX_REPLAY_ARCHIVE_BYTES,
					replay.media,
					this.options.env?.HOME,
				);
			}
			// Never replace an archive that appeared during provider startup.
			signal.throwIfAborted();
			try {
				await link(replay.path, path);
				replay.published = true;
				for (const location of replay.childEditLocations ?? [])
					indexChildEdit(path, location);
			} catch (error) {
				if (
					(error as NodeJS.ErrnoException).code !== "EEXIST" ||
					!(await this.hasTranscript(path))
				)
					throw error;
			}
			await this.discardRootReplay();
		}
		this.transcript = openSync(path, "a", 0o600);
	}

	private async discardRootReplay() {
		const replay = this.rootReplay?.replay;
		this.rootReplay = undefined;
		if (!replay) return;
		try {
			closeSync(replay.fd);
		} finally {
			try {
				if (!replay.published) replay.media.discardStage();
			} finally {
				await rm(replay.path, { force: true });
			}
		}
	}

	private async claimTranscript(
		path: string,
		sessionId: string,
		stopSignal: AbortSignal,
	) {
		await this.checkArchivePaths(
			[acpUsagePath(path), acpChildrenIndexPath(path), acpImageDirectory(path)],
			sessionId,
		);
		stopSignal.throwIfAborted();
		this.checkLaunchSettings();
		// The transcript reserves the identity before registration. A failed
		// registration can have an uncertain outcome, so keep the claim.
		try {
			return openSync(path, "ax", 0o600);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
			throw await this.reusedSessionId(sessionId);
		}
	}

	private async checkArchivePaths(paths: string[], sessionId: string) {
		for (const path of paths) {
			try {
				await lstat(path);
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
				throw error;
			}
			throw await this.reusedSessionId(sessionId);
		}
	}

	private async reusedSessionId(sessionId: string) {
		// The failed bridge does not own this id and must never send session/close.
		this.sessionId = undefined;
		const harness = this.options.harness;
		const client = new DaemonClient();
		try {
			await client.connect(false);
			await client.call(
				"hello",
				{
					protocol: PROTOCOL_VERSION,
					registration: { role: "cli" },
				},
				1000,
			);
			const live = (
				await client.call<PublicAgent[]>(
					"list",
					{ selector: `harness=${harness}` },
					1000,
				)
			).find(
				(agent) => agent.harness === harness && agent.sessionId === sessionId,
			);
			if (live)
				return new RpcError(
					"session_claimed",
					`${live.id} is live in another process; a client may only speak as its own session`,
				);
		} catch {
			// Even without the daemon, an existing archive remains reserved.
		} finally {
			client.close();
		}
		return new RpcError(
			"session_claimed",
			`ACP returned a session ID that Pulsar has already recorded for ${harness}: ${sessionId}. Reopen the saved conversation with --resume if intended.`,
		);
	}

	private async configureStartup(
		connection: ClientConnection,
		sessionId: string,
		signal: AbortSignal,
	) {
		const settings = this.options.settings;
		if (!settings) return;
		for (const pending of this.setupUpdates.splice(0)) {
			if (
				pending.sessionId === sessionId &&
				pending.update.sessionUpdate === "config_option_update"
			) {
				this.setupBudget.metadata.count = Math.max(
					0,
					this.setupBudget.metadata.count - 1,
				);
				this.setupBudget.metadata.bytes = Math.max(
					0,
					this.setupBudget.metadata.bytes -
						Buffer.byteLength(JSON.stringify(pending.update)),
				);
				this.controls.update(pending.update);
			} else this.setupUpdates.push(pending);
		}
		this.startupConfig = true;
		for (const kind of ["model", "effort"] as const) {
			const target = settings[kind];
			if (target === undefined) continue;
			signal.throwIfAborted();
			const result = await this.controls.select(
				connection.agent,
				sessionId,
				target,
				kind,
			);
			if (result.result !== "ok")
				throw new Error(
					`Could not confirm launch ${kind}: ${result.detail ?? "provider refused the setting"}`,
				);
		}
		this.checkLaunchSettings();
	}

	private async connectDaemon() {
		await this.daemon.connect(true);
		if (this.stopping) {
			this.daemon.close();
			return;
		}
		try {
			await this.daemon.call("hello", {
				protocol: PROTOCOL_VERSION,
				version: VERSION,
				registration: this.registration,
			});
			this.ownsSession = true;
			await this.daemon.call("set_status", {
				status: this.turn || this.steering ? "busy" : "idle",
			});
			await this.sendingUsage;
			this.usageConnectionReady = true;
			this.flushTurnUsage();
			await Promise.all(
				[...this.receipts.keys()].map((id) => this.flushReceipt(id)),
			);
		} catch (error) {
			this.daemon.close();
			throw error;
		}
		this.retryMs = 500;
	}

	private reconnectLater() {
		if (this.stopping || this.reconnect || !this.registration) return;
		this.reconnect = setTimeout(() => {
			void this.connectDaemon()
				.catch(() => {
					this.retryMs = Math.min(this.retryMs * 2, 15_000);
				})
				.finally(() => {
					this.reconnect = undefined;
					if (!this.daemon.connected) this.reconnectLater();
				});
		}, this.retryMs);
	}

	private notify(method: string, params: unknown) {
		if (this.daemon.connected)
			void this.daemon.call(method, params).catch(() => {});
	}

	private recordTurnUsage(value: unknown) {
		if (!this.providerTurnUsage) return;
		const usage = acpTurnUsage(this.options.harness, value);
		if (!usage) return;
		// Keep a bounded backlog across a daemon reconnect. Delivery is
		// idempotent if the daemon committed before its reply was lost.
		if (this.usageTurns.length >= 256) return;
		this.usageTurns.push({ id: randomUUID(), at: Date.now(), usage });
		this.flushTurnUsage();
	}

	private flushTurnUsage() {
		if (this.sendingUsage || !this.daemon.connected || !this.usageTurns.length)
			return;
		this.sendingUsage = (async () => {
			while (this.usageConnectionReady) {
				const next = this.usageTurns[0];
				if (!next) break;
				await this.daemon.call("acp.usage.turn", next, 4000);
				this.usageTurns.shift();
				if (!this.usageObserved) {
					this.usageObserved = true;
					this.refreshCapabilities();
				}
			}
		})()
			.catch(() => {})
			.finally(() => {
				this.sendingUsage = undefined;
			});
	}

	private receipt(
		messageId: string,
		accepted: boolean,
		reason?: string,
		steer = false,
		rejected = steer,
	) {
		this.saveReceipt(
			messageId,
			accepted
				? {
						method: "ack",
						params: { messageId, via: steer ? "acp-steer" : "acp" },
					}
				: {
						method: rejected ? "msg.nack" : "nack",
						params: { messageId, reason },
					},
		);
	}

	private unconfirmedHandoff(messageId: string, reason: string) {
		this.saveReceipt(messageId, {
			method: "msg.nack",
			params: { messageId, reason, unconfirmed: true },
		});
	}

	private saveReceipt(messageId: string, receipt: ReceiptUpdate) {
		if (this.receipts.size >= MAX_RECEIPTS) {
			const oldest = this.receipts.keys().next().value;
			if (oldest) this.receipts.delete(oldest);
		}
		this.receipts.set(messageId, receipt);
		void this.flushReceipt(messageId);
	}

	private async flushReceipt(id: string) {
		const receipt = this.receipts.get(id);
		if (
			!receipt ||
			!this.daemon.connected ||
			this.flushingReceipts.has(id) ||
			this.flushingReceipts.size >= MAX_RECEIPTS
		)
			return;
		this.flushingReceipts.add(id);
		try {
			await this.daemon.call(receipt.method, receipt.params, 4000);
			if (this.receipts.get(id) === receipt) this.receipts.delete(id);
		} catch {
			// A reconnect retries the receipt if the socket closed before the reply.
		} finally {
			this.flushingReceipts.delete(id);
			if (this.receipts.get(id) !== receipt) {
				const next = [...this.receipts.keys()].find(
					(key) => !this.flushingReceipts.has(key),
				);
				if (next) void this.flushReceipt(next);
			}
		}
	}

	enqueue(prompt: Prompt) {
		if (
			!prompt.text.trim() ||
			Buffer.byteLength(prompt.text) > MAX_PROMPT_BYTES ||
			this.stopping ||
			this.queue.length >= MAX_QUEUE
		) {
			if (prompt.messageId)
				this.receipt(
					prompt.messageId,
					false,
					"ACP prompt queue is unavailable",
				);
			else if (prompt.text.trim())
				console.error("ACP prompt queue is unavailable");
			return;
		}
		if (prompt.messageId) this.received.add(prompt.messageId);
		this.queue.push(prompt);
		this.drainQueue();
	}

	private drainQueue() {
		if (
			!this.ready ||
			this.stopping ||
			(this.turn && !this.turn.prompt) ||
			this.switchingConfig ||
			this.steering ||
			!this.queue.length
		)
			return;
		const turn = this.turn;
		if (
			turn?.providerPromptInFlight &&
			!turn.cancelled &&
			(this.steeringProtocol ||
				this.antigravityPromptSteering ||
				this.piSteering?.canSubmit ||
				(this.diracSteering && !this.diracInput) ||
				this.qwenSteering) &&
			(this.steeringProtocol !== "goose" || turn.gooseRunId)
		) {
			const index = this.queue.findIndex(
				(prompt) =>
					prompt.urgent &&
					!(this.piSteering?.ready && prompt.images?.length) &&
					(!this.diracSteering ||
						(!prompt.images?.length && diracWhisperText(prompt.text))),
			);
			if (index >= 0) {
				const delivery = this.diracSteering
					? this.steerDirac(index, turn)
					: this.qwenSteering
						? this.steerQwen(index, turn)
						: this.antigravityPromptSteering
							? this.steerAntigravity(index, turn)
							: this.piSteering?.canSubmit
								? this.steerPi(index, turn, this.piSteering)
								: this.steer(index, turn);
				this.steering = delivery.finally(() => {
					this.steering = undefined;
					if (!this.turn && !this.queue.length)
						this.notify("set_status", { status: "idle" });
					this.drainQueue();
				});
				return;
			}
		}
		this.draining ??= this.drain().finally(() => {
			this.draining = undefined;
			this.drainQueue();
		});
	}

	private async steerDirac(index: number, turn: Turn) {
		const prompt = this.queue[index],
			session = this.sessionId,
			connection = this.connection;
		if (!prompt?.messageId || !session || !connection) return;
		const messageId = prompt.messageId;
		this.queue.splice(index, 1);
		const journal = await diracTaskJournal(session, this.options.cwd, {
			...process.env,
			...this.options.env,
		});
		if (
			!journal ||
			turn.cancelled ||
			this.turn !== turn ||
			!turn.providerPromptInFlight
		) {
			if (this.stopping) {
				this.received.delete(messageId);
				this.receipt(
					messageId,
					false,
					"Session closed before whisper submission",
				);
			} else {
				prompt.urgent = undefined;
				this.queue.splice(index, 0, prompt);
			}
			return;
		}

		try {
			const reservation = await this.daemon.call<{ ok: boolean }>(
				"acp.steer",
				{ messageId, phase: "reserve" },
				4000,
			);
			if (!reservation.ok) {
				this.received.delete(messageId);
				return;
			}
		} catch {
			prompt.urgent = undefined;
			this.queue.splice(index, 0, prompt);
			return;
		}
		if (this.stopping) {
			this.received.delete(messageId);
			this.receipt(
				messageId,
				false,
				"Session closed before whisper submission",
			);
			return;
		}
		if (this.turn !== turn || turn.cancelled || !turn.providerPromptInFlight) {
			prompt.urgent = undefined;
			this.queue.splice(index, 0, prompt);
			return;
		}
		this.diracInput = { turn, prompt, sent: new Map(), journal, checks: 0 };
		try {
			await connection.agent.notify("dev.dirac/whisper", {
				sessionId: session,
				text: prompt.text,
			});
		} catch {
			this.finishDiracWhisper("uncertain");
		}
	}

	private checkDiracWhisper() {
		const input = this.diracInput,
			session = this.sessionId;
		if (!input || !session || !input.sent.size || input.checking)
			return input?.checking;
		input.checks++;
		const text = input.prompt.text.trim();
		const ids = new Set(input.sent.keys());
		input.checking = (async () => {
			const receipt = await diracWhisperReceipt(input.journal, text, ids);
			if (receipt) return receipt;
			// A later turn can have a new native task in the same ACP session.
			const current = await diracTaskJournal(session, this.options.cwd, {
				...process.env,
				...this.options.env,
			});
			return current && current !== input.journal
				? diracWhisperReceipt(current, text, ids)
				: false;
		})()
			.then((proven) => {
				if (this.diracInput !== input) return;
				if (proven) this.finishDiracWhisper(input.sent.get(proven)!);
				else if (input.checks < 5 && !input.timer)
					input.timer = setTimeout(() => {
						input.timer = undefined;
						this.checkDiracWhisper();
					}, 250);
			})
			.finally(() => {
				input.checking = undefined;
			});
		return input.checking;
	}

	private finishDiracWhisper(phase: "injected" | "later" | "uncertain") {
		const input = this.diracInput;
		if (!input) return;
		this.diracInput = undefined;
		clearTimeout(input.timer);
		clearTimeout(input.deadline);
		const { prompt } = input,
			messageId = prompt.messageId!;
		if (phase !== "uncertain") {
			this.recordSteeredPrompt(input.turn, prompt);
		}
		this.received.delete(messageId);
		this.saveReceipt(messageId, {
			method: "acp.steer",
			params: { messageId, phase },
		});
		this.drainQueue();
	}

	private async steerQwen(index: number, turn: Turn) {
		const connection = this.connection;
		const session = this.sessionId;
		const prompt = this.queue[index];
		if (!connection || !session || !prompt?.messageId) return;
		const { messageId } = prompt;
		this.queue.splice(index, 1);
		let item: QwenSteeringInput | undefined;
		let submitted = false;
		let result: "recorded" | "unclaimed" | "unconfirmed" = "unclaimed";
		try {
			const content = await this.preparePrompt(prompt);
			item = await QwenSteeringInput.prepare(
				this.options.cwd,
				session,
				prompt.text,
				content,
				{ ...process.env, ...this.options.env },
			);
			if (
				item &&
				this.turn === turn &&
				turn.providerPromptInFlight &&
				!turn.cancelled &&
				!this.stopping
			) {
				this.qwenInput = { item, prompt, turn };
				submitted = true;
				const pending = item;
				const timer = setTimeout(() => void pending.finish(), SETUP_TIMEOUT_MS);
				try {
					void connection.agent
						.request(
							"craft/midTurnSendNow",
							{ sessionId: session },
							{
								cancellationSignal: AbortSignal.timeout(SETUP_TIMEOUT_MS),
								stopWaitingOnCancel: true,
							},
						)
						.catch(() => pending.finish());
					result = await pending.result;
				} finally {
					clearTimeout(timer);
				}
			}
		} catch {
			/* The regular prompt still owns input that was never drained. */
		} finally {
			if (this.qwenInput?.item === item) this.qwenInput = undefined;
			await item?.close();
		}
		if (result === "unclaimed" && submitted) {
			// A late drain carries no turn ID. Let it return empty even if a
			// different turn starts with another urgent message.
			this.qwenSteering = false;
			this.refreshCapabilities();
		}
		if (result === "unclaimed" && !this.stopping) {
			prompt.urgent = undefined;
			this.queue.splice(index, 0, prompt);
			return;
		}
		this.received.delete(messageId);
		if (result === "unconfirmed")
			this.unconfirmedHandoff(
				messageId,
				"Qwen did not confirm in-turn delivery",
			);
		else
			this.receipt(
				messageId,
				result === "recorded",
				result === "unclaimed" ? "Session closed before submission" : undefined,
				true,
			);
	}

	/** Reserve the receipt before Pi sees an input that could outlive this turn. */
	private async steerPi(index: number, turn: Turn, host: PiAcpSteering) {
		const prompt = this.queue[index];
		if (!prompt?.messageId) return;
		const { messageId } = prompt;
		this.queue.splice(index, 1);
		const resumeRegular = () => {
			if (this.stopping) {
				this.received.delete(messageId);
				this.receipt(messageId, false, "ACP session closed before delivery");
				return;
			}
			prompt.urgent = undefined;
			this.queue.splice(index, 0, prompt);
		};
		try {
			const reserved = await this.daemon.call<{ ok: boolean }>(
				"acp.pi.steer",
				{ messageId, phase: "reserve" },
				4000,
			);
			if (!reserved.ok) {
				this.received.delete(messageId);
				return;
			}
			if (
				this.turn !== turn ||
				turn.cancelled ||
				this.stopping ||
				!host.canSubmit
			) {
				resumeRegular();
				return;
			}
		} catch {
			// No native submission was attempted. Even if the reservation
			// reply was lost, this bridge still owns the regular fallback.
			resumeRegular();
			return;
		}
		const finish = (phase: "injected" | "later" | "uncertain") => {
			if (phase !== "uncertain") {
				this.recordSteeredPrompt(turn, prompt);
			}
			this.received.delete(messageId);
			this.saveReceipt(messageId, {
				method: "acp.pi.steer",
				params: { messageId, phase },
			});
		};
		const result = await host.steer(
			prompt.providerText ?? prompt.text,
			(result) => {
				finish(result === "injected" ? "later" : "uncertain");
				this.drainQueue();
			},
		);
		if (result === "idle") resumeRegular();
		else if (result !== "retained") finish(result);
	}

	private async steer(index: number, turn: Turn) {
		const connection = this.connection;
		const sessionId = this.sessionId;
		const prompt = this.queue[index];
		if (!connection || !sessionId || !prompt?.messageId) return;
		const { messageId } = prompt;
		this.queue.splice(index, 1);
		let deferred = false;
		const protocol = this.steeringProtocol;
		const run = protocol === "goose" ? turn.gooseRunId : undefined;
		const requeue = () => {
			if (this.stopping) return false;
			prompt.urgent = undefined;
			delete prompt.verifiedImages;
			this.queue.splice(index, 0, prompt);
			deferred = true;
			return true;
		};
		let submitted = false;
		try {
			const content = await this.preparePrompt(prompt);
			if (this.stopping) throw new Error("ACP session is closing");
			if (
				this.turn !== turn ||
				turn.cancelled ||
				!turn.providerPromptInFlight
			) {
				requeue();
				return;
			}
			const inputId = protocol === "vibe" ? randomUUID() : undefined;
			const refuseUsageSteer = inputId
				? this.vibeUsage?.expectSteer(inputId)
				: undefined;
			submitted = true;
			const result = await connection.agent.request<{
				outcome?: unknown;
				reason?: unknown;
				runId?: unknown;
				messageId?: unknown;
				queue?: unknown;
			}>(
				run
					? "_goose/unstable/session/steer"
					: protocol === "vibe"
						? VIBE_STEER_METHOD
						: "_session/steering",
				{
					sessionId,
					prompt: content,
					...(inputId && { inputId }),
					...(run
						? { expectedRunId: run }
						: { _meta: { steering: { idleBehavior: "promptRequired" } } }),
				},
				{
					cancellationSignal: AbortSignal.timeout(SETUP_TIMEOUT_MS),
					stopWaitingOnCancel: true,
				},
			);
			if (
				run
					? result?.runId === run &&
						typeof result.messageId === "string" &&
						/^steer_[0-9a-f-]{36}$/.test(result.messageId)
					: result?.outcome === "injected"
			) {
				this.recordSteeredPrompt(turn, prompt);
				this.receipt(messageId, true, undefined, true);
			} else if (
				!run &&
				result?.outcome === "promptRequired" &&
				(result.reason === "noRunningTurn" ||
					(protocol === "omp" && result.queue === "steering")) &&
				requeue()
			) {
				refuseUsageSteer?.();
				return;
			} else {
				this.unconfirmedHandoff(
					messageId,
					"ACP did not confirm in-turn delivery",
				);
			}
		} catch (error) {
			if (run && gooseRunRejected(error, run) && requeue()) return;
			// The request may already have been applied. Never replay it.
			if (submitted) {
				this.unconfirmedHandoff(
					messageId,
					"ACP did not confirm in-turn delivery",
				);
			} else
				this.receipt(messageId, false, "ACP prompt was not submitted", true);
		} finally {
			if (!deferred) this.received.delete(messageId);
		}
	}

	/** Antigravity documents concurrent prompts as steering. One request owns
	 * the input even if the provider naturally crosses a turn boundary. */
	private async steerAntigravity(index: number, turn: Turn) {
		const connection = this.connection;
		const sessionId = this.sessionId;
		const prompt = this.queue[index];
		if (!connection || !sessionId || !prompt?.messageId) return;
		const { messageId } = prompt;
		this.queue.splice(index, 1);
		let submitted = false;
		let deferred = false;
		try {
			const content = await this.preparePrompt(prompt);
			if (this.stopping) throw new Error("ACP session is closing");
			if (
				this.turn !== turn ||
				!turn.providerPromptInFlight ||
				turn.cancelled
			) {
				prompt.urgent = undefined;
				this.queue.splice(index, 0, prompt);
				deferred = true;
				return;
			}
			this.recordTurnPrompt(turn);
			this.writeBlock(turn);
			turn.block = undefined;
			const response = connection.agent.request("session/prompt", {
				sessionId,
				prompt: content,
			});
			submitted = true;
			this.recordPrompt(prompt);
			const result = await response;
			if (!result.stopReason || result.stopReason === "cancelled")
				throw new Error("ACP did not confirm completion");
			this.receipt(messageId, true, undefined, true);
		} catch {
			if (submitted)
				this.unconfirmedHandoff(
					messageId,
					"ACP did not confirm the Antigravity prompt",
				);
			else this.receipt(messageId, false, "ACP prompt was not submitted", true);
		} finally {
			if (!deferred) this.received.delete(messageId);
		}
	}

	private async drain() {
		const connection = this.connection;
		const sessionId = this.sessionId;
		if (!connection || !sessionId) return;
		while (!this.stopping && !this.steering) {
			const prompt = this.queue.shift();
			if (!prompt) return;
			const confirmLaunch = this.firstPrompt && !!this.options.settings;
			if (confirmLaunch) {
				try {
					this.checkLaunchSettings();
				} catch (error) {
					const detail = (error as Error).message;
					console.error(detail);
					if (prompt.messageId) {
						this.receipt(prompt.messageId, false, detail, false, true);
						this.received.delete(prompt.messageId);
					}
					continue;
				}
			}
			this.firstPrompt = false;
			const turn: Turn = {
				prompt,
				confirmLaunch,
				cancelled: false,
				delivered: false,
				printed: false,
				permissions: new Map(),
			};
			this.turn = turn;
			this.notify("set_status", { status: "busy" });
			try {
				const content = await this.preparePrompt(prompt);
				if (!prompt.messageId) this.recordTurnPrompt(turn);
				this.vibeUsage?.begin();
				turn.providerPromptInFlight = true;
				const response = connection.agent.request("session/prompt", {
					sessionId,
					prompt: content,
				});
				this.drainQueue();
				const result = await response;
				const usage = (result as { usage?: unknown }).usage;
				this.recordTurnUsage(
					this.vibeUsage
						? this.vibeUsage.finish(
								usage,
								result.stopReason,
								result._meta?.["pulsar.vibe.turnStats"],
							)
						: usage,
				);
				turn.stop?.ended(result.stopReason);
				if (result.stopReason === "cancelled" && !turn.delivered) {
					if (prompt.messageId)
						this.unconfirmedHandoff(
							prompt.messageId,
							"ACP cancelled the prompt before confirming delivery",
						);
				} else {
					this.confirmDelivery(turn);
					if (prompt.messageId && !turn.confirmLaunch)
						this.receipt(prompt.messageId, true);
				}
				this.writeBlock(turn);
				if (result.stopReason === "cancelled") {
					this.record({
						role: "system",
						kind: "system",
						subtype: "interrupted",
						text: "Turn stopped",
					});
				}
			} catch (error) {
				if (turn.providerPromptInFlight) this.vibeUsage?.finish(null);
				this.writeBlock(turn);
				const detail = String(error).slice(0, MAX_TEXT);
				console.error(detail);
				this.record({ role: "system", kind: "system", text: detail });
				// A transport loss or internal provider error can follow acceptance
				// before the first observable session update. Replaying can send twice.
				if (
					prompt.messageId &&
					turn.providerPromptInFlight &&
					!turn.delivered &&
					!refusedPrompt(error, sessionId)
				)
					this.unconfirmedHandoff(prompt.messageId, detail);
				else if (prompt.messageId && !(turn.confirmLaunch && turn.delivered))
					this.receipt(
						prompt.messageId,
						turn.delivered,
						detail,
						false,
						turn.confirmLaunch,
					);
			} finally {
				turn.providerPromptInFlight = false;
				turn.stop?.ended();
				const retained = this.diracInput;
				if (retained?.turn === turn) {
					await this.checkDiracWhisper();
					// Dirac can silently retain input for the next turn. Give its exact
					// native receipt time to arrive without blocking regular prompts.
					if (this.diracInput === retained) {
						retained.deadline = setTimeout(async () => {
							if (this.diracInput !== retained) return;
							await this.checkDiracWhisper();
							if (this.diracInput === retained)
								this.finishDiracWhisper("uncertain");
						}, SETUP_TIMEOUT_MS);
						retained.deadline.unref?.();
					}
				}
				if (this.qwenInput) await this.qwenInput.item.finish();
				this.piSteering?.turnSettled();
				if (this.antigravityPromptSteering && this.steering) {
					await this.steering;
					this.writeBlock(turn);
				}
				this.finishPermissions(turn);
				if (prompt.messageId) this.received.delete(prompt.messageId);
				this.turn = undefined;
				if (turn.printed) this.print("\n");
				if ((!this.queue.length && !this.steering) || this.stopping)
					this.notify("set_status", { status: "idle" });
				await this.flushNativeToolMedia();
			}
		}
	}

	async confirmKimiSend(
		request: import("./kimi-kap-sender.ts").KimiSendConfirmation,
	) {
		if (
			!this.ready ||
			this.stopping ||
			!this.kap ||
			request.rootId !== this.sessionId
		)
			throw new Error("Kimi owner unavailable");
		return this.daemon.call("kimi.send.confirm", request);
	}

	private finishPermissions(turn: Turn) {
		for (const cancel of turn.permissions.values()) cancel();
	}

	async cancel(childSessionId?: string): Promise<InterruptResult> {
		const connection = this.connection;
		if (!connection) return "not-running";
		if (childSessionId !== undefined) {
			if (this.qwenScopes)
				return this.qwenScopes.stop(childSessionId, (method, params) =>
					connection.agent.request(method, params, {
						cancellationSignal: AbortSignal.timeout(3000),
						stopWaitingOnCancel: true,
					}),
				);
			if (this.kap && this.children?.announced(childSessionId))
				return this.kap.stopChild(childSessionId);
			return (
				this.children?.cancel(childSessionId, async () => {
					const sent = connection.agent.notify("session/cancel", {
						sessionId: childSessionId,
					});
					this.cancelChildInteractions(childSessionId);
					await sent;
				}) ?? "not-running"
			);
		}
		const turn = this.turn;
		const sessionId = this.sessionId;
		if (!turn || !sessionId || (turn.prompt && !turn.providerPromptInFlight))
			return "not-running";
		turn.stop ??= new AcpTurnStop();
		return turn.stop.send(async () => {
			turn.cancelled = true;
			const sent = connection.agent.notify("session/cancel", { sessionId });
			void this.qwenInput?.item.finish();
			this.finishPermissions(turn);
			await sent;
		});
	}

	private async permission(
		request: RequestPermissionRequest,
		signal: AbortSignal,
	): Promise<RequestPermissionResponse> {
		const cancelled = { outcome: { outcome: "cancelled" } } as const;
		const ids = new Set(request.options.map((option) => option.optionId));
		if (signal.aborted || ids.size !== request.options.length) return cancelled;
		const allowOnce = request.options.find(
			(option) => option.kind === "allow_once",
		);
		const allowAlways = request.options.find(
			(option) => option.kind === "allow_always",
		);
		const allow = allowOnce ?? allowAlways;
		const deny = request.options.find(
			(option) => option.kind === "reject_once",
		);
		const select = (optionId: string): RequestPermissionResponse => ({
			outcome: { outcome: "selected", optionId },
		});
		const owner =
			this.options.harness === "antigravity" &&
			request.sessionId === this.sessionId
				? antigravityPermissionChild(request.toolCall.toolCallId)
				: undefined;
		const child = owner !== this.sessionId ? owner : undefined;
		// The daemon rechecks the child against the live parent before issuing
		// an approval. A rejected descendant claim never becomes a root prompt.
		const turn = this.turnForInteraction(
			child ?? request.sessionId,
			child !== undefined,
		);
		if (!turn) return cancelled;
		this.confirmDelivery(turn);
		if (
			this.options.harness === "antigravity" &&
			request.toolCall.toolCallId.startsWith("interaction_")
		) {
			const question = antigravityQuestion(request);
			if (!question) return cancelled;
			const answer = await this.interaction(turn, signal, {
				kind: "question",
				tool: "Antigravity question",
				prompt: question.prompt,
			});
			const selected =
				answer?.answer?.kind === "question"
					? question.answer(answer.answer.answers)
					: undefined;
			return selected ? select(selected) : cancelled;
		}
		if (
			this.options.harness === "codex" &&
			request.toolCall.toolCallId.startsWith("plan-review:")
		) {
			const prompt = codexAcpPlan(request);
			if (!prompt) return cancelled;
			const result = await this.interaction(turn, signal, {
				kind: "plan",
				tool: "plan_review",
				prompt,
			});
			if (signal.aborted || turn.cancelled) return cancelled;
			return result?.answer?.kind === "plan"
				? select(result.answer.choice)
				: cancelled;
		}
		const pending = turn.childSessionId
			? this.children?.permissionInput(
					turn.childSessionId,
					request.toolCall.toolCallId,
				)
			: this.tools.permissionInput(
					request.toolCall.toolCallId,
					turn.permissionScope,
				);
		const args = permissionArguments(request.toolCall) ?? pending?.input;
		const protocolKind = request.toolCall.kind ?? pending?.kind;
		if (!allow || args == null) return deny ? select(deny.optionId) : cancelled;
		const result = await this.interaction(turn, signal, {
			kind: "permission",
			tool:
				request.toolCall.title ??
				pending?.title ??
				request.toolCall.kind ??
				"ACP tool",
			sessionRules: allowAlways ? [allowAlways.name] : null,
			input: {
				arguments: args,
				option: allow.name,
				...(protocolKind && { protocolKind }),
			},
		});
		if (signal.aborted || turn.cancelled) return cancelled;
		if (result?.decision === "allow-session" && allowAlways)
			return select(allowAlways.optionId);
		if (result?.decision === "allow-once") return select(allow.optionId);
		return deny ? select(deny.optionId) : cancelled;
	}

	private async elicitation(
		request: CreateElicitationRequest,
		signal: AbortSignal,
	): Promise<CreateElicitationResponse> {
		if (!("sessionId" in request)) return { action: "cancel" };
		const form = elicitationQuestions(request);
		if (!form) return { action: "cancel" };
		const turn = this.turnForInteraction(request.sessionId);
		if (!turn) return { action: "cancel" };
		this.confirmDelivery(turn);
		const answer = await this.interaction(turn, signal, {
			kind: "question",
			tool: "ACP question",
			prompt: form.prompt,
		});
		if (answer?.answer?.kind === "cancel") return { action: "decline" };
		const content =
			answer?.answer?.kind === "question"
				? form.answer(answer.answer.answers)
				: undefined;
		return content ? { action: "accept", content } : { action: "cancel" };
	}

	private async interaction(
		turn: Turn,
		signal: AbortSignal,
		request: Pick<InteractionRequest, "kind" | "tool"> &
			Partial<Pick<InteractionRequest, "input" | "prompt" | "sessionRules">>,
	): Promise<InteractionResult | null> {
		if (
			signal.aborted ||
			!this.daemon.connected ||
			turn.permissions.size >= MAX_PERMISSION_REQUESTS ||
			(turn.childSessionId &&
				this.childPermissionCount() >= MAX_PERMISSION_REQUESTS)
		)
			return null;
		const ref = randomUUID();
		const scope = turn.childSessionId
			? { childSessionId: turn.childSessionId }
			: {};
		if (turn.childSessionId)
			this.childInteractions.set(turn.childSessionId, turn);
		const stopped = new Promise<null>((done) => {
			turn.permissions.set(ref, () => {
				this.notify("interaction.local", { ref, ...scope });
				done(null);
			});
		});
		const cancel = turn.permissions.get(ref)!;
		signal.addEventListener("abort", cancel, { once: true });
		try {
			if (turn.childSessionId) await this.children?.flush();
			if (signal.aborted || turn.cancelled || this.stopping) return null;
			const result = await Promise.race([
				stopped,
				this.daemon
					.call<{ result: InteractionResult | null }>(
						"interaction.ask",
						{
							ref,
							...scope,
							...request,
							timeoutMs: PERMISSION_TIMEOUT_MS,
						},
						PERMISSION_TIMEOUT_MS + 1000,
					)
					.catch(() => null),
			]);
			return turn.cancelled ? null : (result?.result ?? null);
		} finally {
			signal.removeEventListener("abort", cancel);
			turn.permissions.delete(ref);
			if (turn.childSessionId) {
				if (
					!turn.permissions.size &&
					this.childInteractions.get(turn.childSessionId) === turn
				)
					this.childInteractions.delete(turn.childSessionId);
			} else if (!turn.prompt && this.detachedSettled && !turn.permissions.size)
				setImmediate(() => {
					if (this.detachedSettled && !turn.permissions.size)
						this.finishDetached(turn);
				});
		}
	}

	private bufferSetupUpdate(sessionId: string, raw: SessionUpdate) {
		let pendingMediaBytes = 0;
		const update = acpTranscriptUpdate(raw, (encoded) => {
			// Only bounded child and peer payloads wait in memory for ownership checks.
			// Root replay stages media directly beside the verified transcript.
			if (
				(sessionId === this.options.sessionId &&
					raw.sessionUpdate !== "session_message" &&
					raw.sessionUpdate !== "session_message_chunk") ||
				encoded.length + pendingMediaBytes + this.bufferedMediaBytes >
					MAX_SETUP_NOTIFICATION_BYTES / 2
			)
				return false;
			pendingMediaBytes += encoded.length;
			return true;
		});
		let budget = this.setupBudget.history;
		let key: string | undefined;
		switch (update.sessionUpdate) {
			case "available_commands_update":
			case "config_option_update":
			case "current_mode_update":
			case "session_info_update":
			case "usage_update":
				budget = this.setupBudget.metadata;
				break;
			case "agent_message_chunk":
			case "agent_thought_chunk":
			case "user_message_chunk":
			case "tool_call":
			case "tool_call_update":
				if (sessionId === this.options.sessionId) {
					const turn = this.rootReplay;
					if (!this.readingRootReplay || !turn) return;
					const { replay } = turn;
					if (replay.error || replay.full) return;
					try {
						if (
							Buffer.byteLength(JSON.stringify(update)) >
							MAX_SETUP_NOTIFICATION_BYTES
						) {
							this.writeBlock(turn);
							turn.block = undefined;
							replay.partial = true;
						} else {
							const attachment =
								"content" in raw &&
								(raw.sessionUpdate === "user_message_chunk" ||
									raw.sessionUpdate === "agent_thought_chunk" ||
									raw.sessionUpdate === "agent_message_chunk")
									? replay.media.save(raw.content)
									: null;
							const toolMedia =
								raw.sessionUpdate === "tool_call" ||
								raw.sessionUpdate === "tool_call_update"
									? acpToolMedia(raw, replay.media)
									: undefined;
							this.update(turn, update, attachment, toolMedia);
						}
					} catch (error) {
						replay.error = new Error("ACP history replay write failed", {
							cause: error,
						});
					}
					return;
				}
				break;
			case "plan":
			case "plan_update":
			case "plan_removed": {
				budget = this.setupBudget.plans;
				key = planKey(sessionId, update);
				const index = this.setupUpdates.findIndex(
					(item) => item.plan?.key === key,
				);
				if (index >= 0) {
					budget.count--;
					budget.bytes -= this.setupUpdates[index]!.plan!.bytes;
					this.setupUpdates.splice(index, 1);
				}
				break;
			}
			case "compaction_update":
			case "compaction_summary_chunk": {
				const turn = this.rootReplay;
				if (sessionId !== this.options.sessionId) break;
				if (
					this.readingRootReplay &&
					turn &&
					!turn.replay.error &&
					!turn.replay.full
				) {
					try {
						this.recordCompaction(sessionId, update, turn);
					} catch (error) {
						turn.replay.error = new Error("ACP history replay write failed", {
							cause: error,
						});
					}
				}
				return;
			}
			case "notice":
			case "subagent_update":
			case "session_message":
			case "session_message_chunk":
				break;
			default:
				return;
		}
		const bytes = Buffer.byteLength(JSON.stringify(update));
		if (
			budget.count >= 200 ||
			budget.bytes + bytes > MAX_SETUP_NOTIFICATION_BYTES
		) {
			if (budget === this.setupBudget.history && this.readingRootReplay) {
				const owner =
					update.sessionUpdate === "subagent_update"
						? update.sessionId
						: sessionId;
				if (this.partialSetup.size < 200) this.partialSetup.add(owner);
				if (this.rootReplay) {
					if (owner === this.options.sessionId)
						this.rootReplay.replay.partial = true;
					else this.rootReplay.replay.partialChildren = true;
				}
			}
			return;
		}
		budget.count++;
		budget.bytes += bytes;
		this.bufferedMediaBytes += pendingMediaBytes;
		this.setupUpdates.push({
			sessionId,
			update,
			...(key && { plan: { key, bytes } }),
		});
	}

	private applySetupUpdates(sessionId: string) {
		for (const pending of this.setupUpdates.splice(0)) {
			if (this.childUpdate(pending.sessionId, pending.update)) continue;
			if (pending.sessionId === sessionId) {
				if (
					pending.update.sessionUpdate === "session_info_update" ||
					pending.update.sessionUpdate === "compaction_update" ||
					pending.update.sessionUpdate === "usage_update" ||
					isPlanUpdate(pending.update)
				)
					this.sessionUpdate(pending.update);
				else this.controls.update(pending.update);
			}
		}
		for (const id of this.partialSetup) this.children?.markReplayPartial(id);
		this.partialSetup.clear();
	}

	private childUpdate(sessionId: string, update: SessionUpdate): boolean {
		try {
			if (
				this.sessionId &&
				this.children &&
				this.vibeChildren &&
				applyVibeChild(
					this.sessionId,
					sessionId,
					update,
					this.children,
					this.vibeChildren,
				)
			)
				return true;
			if (update.sessionUpdate === "notice") {
				const root = sessionId === this.sessionId;
				if (root || this.children?.announced(sessionId)) {
					const title = conversationTitle(update.title);
					if (title)
						this.notify("acp.notice", {
							title,
							description: conversationTitle(update.description),
							severity: update.severity,
							...(root ? {} : { childSessionId: sessionId }),
						});
				}
				return true;
			}
			if (
				update.sessionUpdate === "subagent_update" &&
				update.state?.state === "idle" &&
				this.children?.ownedBy(update.sessionId, sessionId)
			)
				this.cancelChildInteractions(update.sessionId);
			const used =
				this.children?.update(sessionId, update, (event) =>
					this.record(event),
				) ?? false;
			if (
				this.kap &&
				update.sessionUpdate === "subagent_update" &&
				this.children?.ownedBy(update.sessionId, sessionId)
			)
				this.children.setPromptable(update.sessionId, true);
			return used;
		} catch (error) {
			console.error("ACP child update could not be recorded", error);
			return (
				sessionId !== this.sessionId ||
				update.sessionUpdate === "subagent_update"
			);
		}
	}

	private commandCatalog() {
		return this.commands.list(this.controls.catalog());
	}

	private checkLaunchSettings() {
		for (const kind of ["model", "effort"] as const) {
			const target = this.options.settings?.[kind];
			if (target !== undefined && this.controls.current(kind) !== target)
				throw new Error(
					`The provider did not retain the requested launch ${kind}; prompt not sent.`,
				);
		}
	}

	private runtimeMeta() {
		const commands = this.commandCatalog();
		return {
			...(this.conversationTitle !== undefined
				? { acpTitle: this.conversationTitle }
				: {}),
			acpControlsRevision: createHash("sha256")
				.update(
					JSON.stringify([
						[...commands.values()].map(({ entry }) => entry),
						this.controls.selection?.current,
						this.controls.modeChoices(),
					]),
				)
				.digest("hex")
				.slice(0, 16),
			acpEffort: this.controls.current("effort") ?? "",
			acpModes: this.controls.selection?.modes.length ? "1" : "0",
			acpCommands: commands.size ? "1" : "0",
			acpSubagents:
				this.children?.observed || this.options.harness === "kimi" ? "1" : "0",
			acpSkills: [...commands.values()].some(({ entry }) => entry.skill)
				? "1"
				: "0",
			acpUsage: this.usageObserved ? "1" : "0",
			acpSteer:
				this.steeringProtocol ||
				this.antigravityPromptSteering ||
				this.qwenSteering ||
				this.diracSteering ||
				this.piSteering?.ready
					? "1"
					: "0",
		};
	}

	private refreshCapabilities() {
		const registration = this.registration;
		if (!registration || this.stopping) return;
		const next = this.runtimeMeta();
		if (
			registration.model === this.controls.model &&
			Object.entries(next).every(
				([key, value]) => registration.meta?.[key] === value,
			)
		)
			return;
		registration.model = this.controls.model;
		registration.meta = { ...registration.meta, ...next };
		// A repeated hello on this socket refreshes the public session without
		// creating a second extension registration.
		this.notify("hello", {
			protocol: PROTOCOL_VERSION,
			version: VERSION,
			registration,
		});
	}

	private sessionUpdate(update: SessionUpdate) {
		if (update.sessionUpdate === "user_message_chunk")
			this.vibeUsage?.userMessage(update.messageId);
		if (update.sessionUpdate === "session_info_update") {
			if (this.steeringProtocol === "goose" && this.turn?.prompt) {
				const meta = update._meta?.goose as
					| { activeRunId?: unknown }
					| undefined;
				if (meta?.activeRunId === null) delete this.turn.gooseRunId;
				else if (
					typeof meta?.activeRunId === "string" &&
					/^run_[0-9a-f-]{36}$/.test(meta.activeRunId)
				) {
					this.turn.gooseRunId = meta.activeRunId;
					this.drainQueue();
				}
			}
			if (update.title !== undefined) {
				const title = conversationTitle(update.title);
				if (this.conversationTitle !== title) {
					this.conversationTitle = title;
					this.refreshCapabilities();
				}
			}
		} else if (isPlanUpdate(update) && this.sessionId) {
			const event = this.plans.apply(this.sessionId, update);
			if (!event) return;
			if (this.turn) {
				this.confirmDelivery(this.turn);
				this.writeBlock(this.turn);
				this.turn.block = undefined;
			}
			this.record(event);
		} else if (isCompactionUpdate(update) && this.sessionId) {
			this.recordCompaction(this.sessionId, update, this.turn);
		} else if (this.controls.update(update)) {
			this.refreshCapabilities();
		} else if (update.sessionUpdate === "usage_update") {
			this.usageWriter?.add(update);
			this.vibeUsage?.observe(update._meta);
			if (this.turn && !this.turn.prompt) {
				if (this.detachedActivity === "usage-settled")
					this.settleDetached(this.turn);
				else this.refreshDetached(this.turn);
			}
		} else if (this.turn) {
			if (!this.turn.prompt) this.refreshDetached(this.turn);
			this.update(this.turn, update);
		} else if (this.detachedActivity) {
			if (
				update.sessionUpdate === "agent_message_chunk" ||
				update.sessionUpdate === "agent_thought_chunk" ||
				(update.sessionUpdate === "user_message_chunk" &&
					this.detachedActivity === "quiet")
			) {
				if (acpMessageChunk(update.content))
					this.update(this.detachedTurn(), update);
			} else if (
				this.detachedActivity === "quiet" &&
				update.sessionUpdate === "tool_call" &&
				(update.status === "pending" || update.status === "in_progress")
			) {
				this.update(this.detachedTurn(), update);
			} else if (
				update.sessionUpdate === "tool_call" ||
				(update.sessionUpdate === "tool_call_update" &&
					this.tools.has(update.toolCallId))
			) {
				this.updateTool(update);
			}
		}
	}

	private recordCompaction(
		sessionId: string,
		update: Extract<
			SessionUpdate,
			{ sessionUpdate: "compaction_update" | "compaction_summary_chunk" }
		>,
		turn?: Turn,
	) {
		const event = this.compactions.apply(sessionId, update);
		if (!event) return;
		if (turn) {
			this.writeBlock(turn);
			turn.block = undefined;
		}
		this.record(event, turn?.replay);
	}

	private turnForInteraction(
		sessionId: unknown,
		providerChild = false,
	): Turn | undefined {
		if (!this.ready || this.stopping) return;
		if (
			typeof sessionId === "string" &&
			(providerChild || this.children?.announced(sessionId))
		) {
			let turn = this.childInteractions.get(sessionId);
			if (!turn && this.childInteractions.size < MAX_PERMISSION_REQUESTS) {
				turn = {
					childSessionId: sessionId,
					cancelled: false,
					delivered: true,
					printed: false,
					permissions: new Map(),
				};
			}
			return turn?.cancelled ? undefined : turn;
		}
		if (sessionId !== this.sessionId || this.turn?.cancelled) return;
		return (
			this.turn ?? (this.detachedActivity ? this.detachedTurn() : undefined)
		);
	}

	private childPermissionCount() {
		return [...this.childInteractions.values()].reduce(
			(count, turn) => count + turn.permissions.size,
			0,
		);
	}

	private cancelChildInteractions(sessionId: string) {
		const turn = this.childInteractions.get(sessionId);
		if (!turn) return;
		turn.cancelled = true;
		this.finishPermissions(turn);
	}

	private detachedTurn(): Turn {
		this.vibeUsage?.invalidate();
		const turn: Turn = {
			cancelled: false,
			delivered: true,
			printed: false,
			permissions: new Map(),
		};
		this.turn = turn;
		this.notify("set_status", { status: "busy" });
		this.refreshDetached(turn);
		return turn;
	}

	private refreshDetached(turn: Turn) {
		this.detachedSettled = false;
		clearTimeout(this.detachedTimeout);
		this.detachedTimeout = setTimeout(
			() => this.settleDetached(turn),
			DETACHED_QUIET_MS,
		);
		this.detachedTimeout.unref();
	}

	private settleDetached(turn: Turn) {
		if (turn !== this.turn) return;
		this.detachedSettled = true;
		if (!turn.permissions.size) this.finishDetached(turn);
	}

	private finishDetached(turn: Turn) {
		if (turn !== this.turn) return;
		turn.stop?.ended();
		clearTimeout(this.detachedTimeout);
		this.writeBlock(turn);
		if (turn.printed) this.print("\n");
		this.turn = undefined;
		void this.flushNativeToolMedia();
		this.notify("set_status", { status: "idle" });
		this.drainQueue();
	}

	/** Feed only lifecycle events whose native parent chain the Kilo plugin verified. */
	kiloChildStatus(
		parent: string,
		id: string,
		status: "created" | "running" | "completed" | "failed" | "cancelled",
		title?: string,
	) {
		if (this.options.harness === "kilo" && this.children?.ownedBy(id, parent))
			this.addressedChildren?.observe({
				type: "status",
				rootSessionId: this.sessionId,
				parentSessionId: parent,
				childSessionId: id,
				status,
				title,
			});
	}

	kiloDeliveryEcho(id: string, text: string) {
		return this.addressedChildren?.deliveryEcho(id, text) === true;
	}

	private async control(request: {
		lineage?: unknown;
		callId?: unknown;
		proof?: unknown;
		tool?: unknown;
		childSessionId?: unknown;
		kind?: string;
		line?: string;
		mode?: string;
	}) {
		// Registration makes discovery visible before a resumed archive is open
		// and the provider's buffered command/mode updates have been applied.
		if (!this.ready && !this.stopping) {
			if (request.kind === "mode.get" || request.kind === "commands")
				await this.startupFinished;
			else return { result: "busy", detail: "The ACP session is starting." };
		}
		if (!this.ready || !this.connection || !this.sessionId || this.stopping)
			return {
				result: "unsupported",
				detail: "The ACP session is unavailable.",
			};
		if (request.childSessionId !== undefined) {
			if (
				typeof request.childSessionId !== "string" ||
				!this.children?.announced(request.childSessionId)
			)
				return { result: "unsupported" };
			if (
				this.kap &&
				(request.kind === "commands" ||
					(request.kind === "command" && typeof request.line === "string"))
			)
				return this.kap.childCommand(
					request.childSessionId,
					request.kind === "commands" ? undefined : request.line,
				);
			if (request.kind === "commands")
				return (
					this.addressedChildren?.command(request.childSessionId) ?? {
						result: "unsupported",
					}
				);
			if (request.kind === "command" && typeof request.line === "string")
				return (
					this.addressedChildren?.command(
						request.childSessionId,
						request.line,
					) ?? { result: "unsupported" }
				);
			return { result: "unsupported" };
		}

		if (request.kind === "acp.tool.scope") {
			if (this.options.harness === "qwen") {
				const sessionId = await this.qwenScopes?.consume(
					request.callId,
					request.proof,
					request.tool,
				);
				return sessionId
					? { result: "ok", sessionId }
					: { result: "unsupported" };
			}
			if (this.options.harness === "kilo") {
				const path = request.lineage;
				if (
					!kiloLineage(path) ||
					path[0] !== this.sessionId ||
					!this.children ||
					this.toolScopes?.consumeHostClaim(
						JSON.stringify(path),
						request.callId,
						request.proof,
						request.tool,
						OPENCODE_SESSION_ID,
					) !== path.at(-1)
				)
					return { result: "unsupported" };
				for (let i = 1; i < path.length; i++) {
					const parent = path[i - 1]!,
						id = path[i]!;
					if (!this.children.announced(id))
						this.children.update(
							parent,
							{
								sessionUpdate: "subagent_update",
								sessionId: id,
								title: "Kilo task",
							},
							() => {},
						);
					if (!this.children.ownedBy(id, parent))
						return { result: "unsupported" };
				}
				if (path.length > 1) await this.children.flush();
				return { result: "ok", sessionId: path.at(-1) };
			}
			if (
				this.options.harness === "antigravity" ||
				(this.addressedChildren && !this.gooseDelegates)
			) {
				const sessionId = this.toolScopes?.consumeHostClaim(
					this.sessionId,
					request.callId,
					request.proof,
					request.tool,
					this.addressedChildren ? OPENCODE_SESSION_ID : undefined,
				);
				if (this.addressedChildren && sessionId !== this.sessionId) {
					if (!sessionId || !this.children?.announced(sessionId))
						return { result: "unsupported" };
					await this.children.flush();
				}
				// The daemon independently resolves an active descendant in the native conversation index.
				return sessionId
					? { result: "ok", sessionId }
					: { result: "unsupported" };
			}
			const sessionId = this.toolScopes?.consume(
				request.callId,
				request.proof,
				request.tool,
			);
			if (sessionId && sessionId === this.sessionId)
				return { result: "ok", sessionId };
			if (sessionId && this.children?.announced(sessionId)) {
				await this.children.flush();
				return { result: "ok", sessionId };
			}
			return { result: "unsupported" };
		}
		const line =
			request.kind === "command" && typeof request.line === "string"
				? request.line
				: null;
		const name =
			line && /^\/([A-Za-z0-9][A-Za-z0-9:_.-]{0,127})(?: |$)/.exec(line)?.[1];
		if (request.kind === "commands" || request.kind === "command") {
			await this.commands.refresh(
				!!(name && this.commandCatalog().get(name)?.revalidateSkill),
			);
			if (this.stopping)
				return {
					result: "unsupported",
					detail: "The ACP session is unavailable.",
				};
			this.refreshCapabilities();
		}
		const modes = this.controls.selection;
		const busy =
			!!this.turn ||
			!!this.steering ||
			this.switchingConfig ||
			this.queue.length > 0;
		if (request.kind === "mode.get") {
			return {
				result: "ok",
				mode: modes?.current ?? null,
				modes: this.controls.modeChoices(),
				canSwitch: !busy && !!modes?.modes.length,
				...(busy
					? { detail: "Wait for the current ACP operation to finish." }
					: {}),
			};
		}
		if (request.kind === "commands") {
			const entries = [...this.commandCatalog().values()];
			return {
				result: "ok",
				commands: entries.map(({ entry }) => entry),
				runnable: !busy && entries.length > 0,
				...(busy
					? { detail: "Wait for the current ACP operation to finish." }
					: {}),
			};
		}
		const busyResult = {
			result: "busy" as const,
			detail: "Wait for the current ACP operation to finish.",
		};
		if (request.kind === "mode.set" && typeof request.mode === "string")
			return busy ? busyResult : this.selectConfig(request.mode, "mode");

		if (line !== null) {
			if (!name || line.length > 4000 || /\p{Cc}/u.test(line))
				return { result: "unsupported", detail: "Invalid ACP command." };
			const args = line.slice(name.length + 1).trim();
			if (isAcpSelectorCommand(name)) {
				const choices = this.controls.commandChoices(name);
				const native = this.controls.commands.find(
					(entry) => entry.name === name,
				);
				if (choices.length) {
					if (args && this.controls.hasChoice(name, args))
						return busy ? busyResult : this.selectConfig(args, name);
					// A provider can also support a native /effort subcommand such as "status".
					if (!native || (args && !(name === "effort" && native.args)))
						return {
							result: "unsupported",
							detail: this.controls.commandHelp(name),
						};
				}
			}

			const command = this.commandCatalog().get(name);
			if (command) {
				if (busy) return busyResult;
				this.enqueue({
					text: line,
					command: true,
					...(command.skillPath
						? {
								providerText: antigravitySkillPrompt(command.skillPath, args),
							}
						: {}),
				});
				return { result: "ok" };
			}
			return {
				result: "unsupported",
				detail: "The session does not have this ACP command or skill.",
			};
		}
		return { result: "unsupported", detail: "Unknown ACP control request." };
	}

	private async selectConfig(
		target: string,
		kind: "mode" | AcpSelectorCommand,
	) {
		if (!this.connection || !this.sessionId) return { result: "unsupported" };
		this.switchingConfig = true;
		try {
			return await this.controls.select(
				this.connection.agent,
				this.sessionId,
				target,
				kind,
			);
		} finally {
			this.switchingConfig = false;
			this.refreshCapabilities();
			this.drainQueue();
		}
	}

	private confirmDelivery(turn: Turn) {
		if (turn.delivered) return;
		turn.delivered = true;
		if (turn.prompt?.messageId) {
			this.recordTurnPrompt(turn);
			if (turn.confirmLaunch) this.receipt(turn.prompt.messageId, true);
		}
	}

	private recordSteeredPrompt(owner: Turn, prompt: Prompt) {
		// Pi and Dirac can confirm this input after a different prompt starts.
		if (this.turn === owner && owner.providerPromptInFlight) {
			this.confirmDelivery(owner);
			this.writeBlock(owner);
			owner.block = undefined;
		}
		this.recordPrompt(prompt);
	}

	private recordTurnPrompt(turn: Turn) {
		if (!turn.prompt || turn.promptRecorded) return;
		this.recordPrompt(turn.prompt);
		turn.promptRecorded = true;
	}

	stopTerminalOutput() {
		this.terminalOutput = false;
	}

	private print(text: string) {
		if (
			this.terminalOutput &&
			process.stdout.writableLength < MAX_OUTPUT_BACKLOG
		)
			process.stdout.write(text.slice(0, MAX_TEXT));
	}

	private async preparePrompt(prompt: Prompt) {
		const content = await acpPrompt(
			prompt.providerText ?? prompt.text,
			prompt.images,
		);
		if (prompt.images?.length)
			prompt.verifiedImages = content.filter((block) => block.type === "image");
		return content;
	}

	private recordPrompt(prompt: Prompt) {
		const acpImages = prompt.verifiedImages?.flatMap(
			(block) => this.media?.save(block) ?? [],
		);
		delete prompt.verifiedImages;
		const parsed = prompt.messageId ? parsePush(prompt.text) : null;
		if (parsed) {
			const { sender, from, body, messageId, machine, attempt } = parsed;
			this.record({
				role: sender === "operator" ? "user" : "peer",
				kind: sender === "operator" ? "text" : "peer",
				text: body,
				...(acpImages?.length && { acpImages }),
				from,
				pulsar: { sender, messageId, machine, attempt },
			});
		} else {
			this.record({
				role: "user",
				kind: "text",
				text: prompt.text,
				...(acpImages?.length && { acpImages }),
				...(prompt.command ? { subtype: "command" } : {}),
			});
		}
	}

	private update(
		turn: Turn,
		update: SessionUpdate,
		preparedMedia?: AcpMediaRef | null,
		replayToolMedia?: AcpMediaRef[],
	) {
		const type = update.sessionUpdate;
		if (
			type === "agent_message_chunk" ||
			type === "agent_thought_chunk" ||
			(type === "user_message_chunk" &&
				!turn.prompt &&
				(turn.replay || this.detachedActivity === "quiet"))
		) {
			this.confirmDelivery(turn);
			const text = acpMessageChunk(update.content);
			const attachment = turn.replay
				? preparedMedia
				: this.media?.save(update.content);
			if (!text) return;
			const kind =
				type === "user_message_chunk"
					? "user"
					: type === "agent_thought_chunk"
						? "thinking"
						: "text";
			if (kind === "text" && !turn.replay) turn.printed = true;
			if (
				turn.block?.kind !== kind ||
				turn.block.messageId !== update.messageId ||
				(attachment && (turn.block.attachments?.length ?? 0) >= 32)
			) {
				this.writeBlock(turn);
				turn.block = undefined;
			}
			// Keep streaming replacements bounded while retaining the whole reply.
			// A JSON character may need six bytes when escaped in the transcript.
			const limit = MAX_TEXT / 2;
			let offset = 0;
			while (offset < text.length) {
				turn.block ??= {
					id: randomUUID(),
					kind,
					messageId: update.messageId,
					text: "",
					lastWrite: 0,
					written: 0,
				};
				const block = turn.block;
				if (attachment && offset === 0) {
					block.attachments ??= [];
					block.attachments.push(attachment);
				}
				let end = Math.min(text.length, offset + limit - block.text.length);
				if (end < text.length && /[\uD800-\uDBFF]/.test(text[end - 1] ?? ""))
					end--;
				const part = text.slice(offset, end);
				if (kind === "text" && !turn.replay) this.print(part);
				block.text += part;
				offset = end;
				if (offset < text.length || block.text.length === limit) {
					this.writeBlock(turn);
					turn.block = undefined;
				} else if (
					!turn.replay &&
					Date.now() - block.lastWrite >= TRANSCRIPT_UPDATE_MS
				) {
					this.writeBlock(turn);
				}
			}
			return;
		}
		if (type !== "tool_call" && type !== "tool_call_update") return;
		this.confirmDelivery(turn);
		if (type === "tool_call" || turn.replay) {
			this.writeBlock(turn);
			turn.block = undefined;
		}
		if (turn.replay) {
			for (const event of turn.replay.tools.apply(
				update,
				this.options.harness,
				false,
				undefined,
				replayToolMedia,
			))
				this.record(event, turn.replay);
			return;
		}
		turn.permissionScope ??= Symbol();
		this.updateTool(update, turn.permissionScope);
	}

	private updateTool(
		update: Extract<
			SessionUpdate,
			{ sessionUpdate: "tool_call" | "tool_call_update" }
		>,
		permissionScope?: symbol,
	) {
		for (const event of this.tools.apply(
			update,
			this.options.harness,
			false,
			permissionScope,
			this.media ? acpToolMedia(update, this.media) : undefined,
		)) {
			const row = { ...event, ts: Date.now() };
			this.record(row);
			if (
				this.options.harness !== "antigravity" ||
				event.kind !== "tool_result" ||
				!event.tool
			)
				continue;
			const id = event.tool.callId;
			this.pendingToolMedia.delete(id);
			if (this.pendingToolMedia.size < 256 && confirmedToolMedia(event))
				this.pendingToolMedia.set(id, row);
		}
		if (!this.turn) void this.flushNativeToolMedia();
	}

	/** Reuse the live transcript's stable event ID and original timestamp when
	 * the native store confirms a completed read. Look up one batch per turn. */
	private flushNativeToolMedia(): Promise<void> | undefined {
		if (this.nativeMediaFlush) return this.nativeMediaFlush;
		const session = this.sessionId;
		const writer = this.media;
		if (!session || !writer || !this.pendingToolMedia.size) return;
		this.nativeMediaFlush = (async () => {
			while (this.pendingToolMedia.size) {
				const rows = new Map(this.pendingToolMedia);
				const refs = await recoverAntigravityToolMedia(
					session,
					rows,
					writer,
					this.options.env?.HOME,
				).catch(() => new Map<string, AcpMediaRef[]>());
				for (const [id, row] of rows) {
					if (this.pendingToolMedia.get(id) !== row) continue;
					this.pendingToolMedia.delete(id);
					const acpImages = refs.get(id);
					if (acpImages) this.record({ ...row, acpImages });
				}
			}
		})().finally(() => {
			this.nativeMediaFlush = undefined;
		});
		return this.nativeMediaFlush;
	}

	private writeBlock(turn: Turn) {
		const block = turn.block;
		if (!block || block.written === block.text.length) return;
		this.record(
			{
				role: block.kind === "user" ? "user" : "assistant",
				kind: block.kind === "user" ? "text" : block.kind,
				text: block.text,
				id: block.id,
				...(block.attachments?.length && { acpImages: block.attachments }),
			},
			turn.replay,
		);
		block.written = block.text.length;
		block.lastWrite = Date.now();
	}

	private record(
		event: Omit<TranscriptEvent, "id" | "ts"> & {
			id?: string;
			acpImages?: AcpMediaRef[];
		},
		replay?: RootReplay,
		notice = false,
	) {
		const file = replay?.fd ?? this.transcript;
		if (file === undefined) return;
		try {
			const { text, ...rest } = event;
			const session = this.sessionId ?? this.options.sessionId;
			const scope =
				this.options.harness === "antigravity"
					? namespacedChild(session, rest.tool?.callId)
					: undefined;
			const row = {
				...(scope && { sidechain: scope.child }),
				id: randomUUID(),
				ts: Date.now(),
				...rest,
				text: text.slice(0, MAX_TEXT),
			};
			let line = JSON.stringify(row);
			if (Buffer.byteLength(line) > MAX_TEXT * 4) {
				row.text = row.text.slice(0, MAX_TEXT / 4);
				if (row.tool)
					row.tool = { ...row.tool, input: undefined, truncated: true };
				line = JSON.stringify(row);
			}
			const length = Buffer.byteLength(line) + 1;
			if (length > MAX_TEXT * 4 + 1) {
				if (replay) replay.partial = true;
				return;
			}
			if (
				replay &&
				replay.bytes + length >
					MAX_REPLAY_ARCHIVE_BYTES - (notice ? 0 : REPLAY_NOTICE_BYTES)
			) {
				replay.partial = true;
				replay.full = true;
				return;
			}
			const indexed =
				scope &&
				row.kind === "tool_result" &&
				row.tool?.isError === false &&
				row.tool?.detail?.edits !== undefined;
			const offset = indexed ? (replay?.bytes ?? fstatSync(file).size) : 0;
			const bytes = writeSync(file, `${line}\n`);
			if (indexed && scope && session && bytes === length) {
				const location = { ...scope, offset, length };
				if (replay) {
					replay.childEditLocations ??= [];
					replay.childEditLocations.push(location);
				} else
					indexChildEdit(
						acpTranscriptPath(this.options.harness, session),
						location,
					);
			}
			if (replay) {
				if (bytes !== length)
					throw new Error("Incomplete ACP transcript write");
				replay.bytes += bytes;
			}
		} catch (error) {
			if (replay) throw error;
			console.error("ACP transcript write failed", error);
		}
	}

	async close() {
		this.stopping = true;
		this.piSteering?.close();
		this.kiloEvents?.close();
		this.qwenScopes?.close();
		this.vibeChildren?.close();
		this.vibeChildren = undefined;
		await this.checkDiracWhisper();
		this.finishDiracWhisper("uncertain");
		void this.qwenInput?.item.finish();
		this.finishStartup();
		for (const id of this.childInteractions.keys())
			this.cancelChildInteractions(id);
		clearTimeout(this.reconnect);
		clearTimeout(this.detachedTimeout);
		for (const prompt of this.queue) {
			if (prompt.messageId)
				this.receipt(
					prompt.messageId,
					false,
					"ACP session closed before delivery",
				);
		}
		if (this.turn) {
			this.turn.cancelled = true;
			this.finishPermissions(this.turn);
			if (!this.turn.prompt) this.writeBlock(this.turn);
		}
		const connection = this.connection;
		if (
			connection &&
			!connection.signal.aborted &&
			this.sessionId &&
			(!this.options.sessionId || this.ownsSession)
		) {
			if (this.capabilities?.sessionCapabilities?.close != null) {
				await connection.agent
					.request(
						"session/close",
						{ sessionId: this.sessionId },
						{
							cancellationSignal: AbortSignal.timeout(1000),
							stopWaitingOnCancel: true,
						},
					)
					.catch(() => {});
			} else if (this.turn) {
				void this.cancel().catch(() => {});
			}
		}
		connection?.close();
		await this.draining;
		await this.children?.flush();
		await this.steering;
		await this.usageWriter?.finish();
		await this.sendingUsage;
		await this.flushNativeToolMedia();
		this.daemon.close();
		if (this.transcript !== undefined) closeSync(this.transcript);
		await this.discardRootReplay();
	}
}

export async function runAcpBridge(options: AcpBridgeOptions): Promise<void> {
	const [binary, ...args] = options.command;
	if (!binary) throw new Error("An ACP command is required");
	const cwd = resolve(options.cwd);
	const useKap =
		options.harness === "kimi" &&
		(await import("./kimi-kap-owner.ts").then((owner) =>
			options.sessionId
				? owner.isKimiKapOwner(options.sessionId)
				: owner.newKimiKapOwner(options.command, cwd, {
						...process.env,
						...options.env,
					}),
		));
	const identityDir = await mkdtemp(join(tmpdir(), "pulsar-acp-"));
	const identityPath = join(identityDir, "session.json");
	const toolKey = [
		"claude",
		"antigravity",
		"opencode",
		"kilo",
		"qwen",
	].includes(options.harness)
		? randomUUID()
		: undefined;
	const mcp: McpServerStdio = {
		name: "pulsar",
		command: process.execPath,
		args: [resolve(process.argv[1] ?? "pulsar"), "mcp"],
		env: [
			{ name: ACP_IDENTITY_ENV, value: identityPath },
			...(toolKey ? [{ name: ACP_TOOL_KEY, value: toolKey }] : []),
			{ name: "PULSAR_HOME", value: resolve(stateDir()) },
		],
	};
	const env: NodeJS.ProcessEnv = {
		...process.env,
		...options.env,
		// These providers share their root shell environment with their children.
		[ACP_IDENTITY_ENV]: ["dirac", "kimi", "kilo", "qwen"].includes(
			options.harness,
		)
			? ACP_UNSCOPED_SHELL
			: identityPath,
	};

	if (useKap) {
		const controller = new AbortController();
		const stop = () => controller.abort();
		process.once("SIGTERM", stop);
		process.once("SIGINT", stop);
		process.once("SIGHUP", stop);
		let client: import("./kimi-kap-client.ts").KimiKapClient | undefined,
			bridge: Bridge | undefined,
			kap: KimiKapAgent | undefined;
		let stopInput: (() => void) | undefined;
		let fallback = false;
		try {
			const [{ KimiKapClient }, { KimiKapAgent }] = await Promise.all([
				import("./kimi-kap-client.ts"),
				import("./kimi-kap-agent.ts"),
			]);
			const { kimiKapPath, markKimiKapOwner } = await import(
				"./kimi-kap-owner.ts"
			);
			const hostPath = await kimiKapPath(identityDir, env.PATH);
			client = await KimiKapClient.start(
				binary,
				cwd,
				{ ...env, PATH: hostPath, [ACP_IDENTITY_ENV]: ACP_UNSCOPED_SHELL },
				controller.signal,
			);

			kap = new KimiKapAgent(client, cwd, markKimiKapOwner);
			bridge = new Bridge(
				{ ...options, cwd },
				identityPath,
				undefined,
				undefined,
				kap,
			);
			const { connection, sessionId } = await bridge.start(
				{ open: (app) => app.connect(kap!.app) },
				client.pid,
				controller.signal,
				[],
			);
			const { KimiKapSender } = await import("./kimi-kap-sender.ts");
			const owner = bridge;
			kap.sender = new KimiKapSender((request) =>
				owner.confirmKimiSend(request),
			);
			console.error(`Kimi KAP session ${sessionId}`);
			if (options.initialPrompt) owner.enqueue({ text: options.initialPrompt });
			stopInput = readPromptLines((text) => owner.enqueue({ text }));
			if (!controller.signal.aborted)
				await Promise.race([
					client.closed,
					connection.closed,
					new Promise<void>((done) =>
						controller.signal.addEventListener("abort", () => done(), {
							once: true,
						}),
					),
				]);
			if (!controller.signal.aborted)
				throw new Error("Kimi managed owner closed");
		} catch (error) {
			if (client || options.sessionId || controller.signal.aborted) throw error;
			// No KAP session could have been created before the private server
			// completed its handshake. The stock ACP transport is still available.
			fallback = true;
		} finally {
			stopInput?.();
			kap?.close();
			await kap?.sender?.close();
			await bridge?.close();
			await client?.close();
			for (const event of ["SIGTERM", "SIGINT", "SIGHUP"] as const)
				process.removeListener(event, stop);
			if (!fallback) await rm(identityDir, { recursive: true, force: true });
		}
		if (!fallback) return;
	}
	// Shared transports require a provider hook or plugin to identify each caller.
	let mcpServers = ["kimi", "kilo", "qwen"].includes(options.harness)
		? []
		: [mcp];
	let qwenScopes: QwenToolScopes | undefined;
	if (options.harness === "qwen" && toolKey) {
		const scope = new QwenToolScopes(identityDir, toolKey);
		try {
			if (await scope.start(env)) {
				qwenScopes = scope;
				mcpServers = [mcp];
			}
		} catch (error) {
			scope.close();
			await rm(identityDir, { recursive: true, force: true });
			throw error;
		}
	}
	let scopedKilo = false;
	let kiloEvents: KiloEvents | undefined;
	if (options.harness === "kilo" && toolKey) {
		try {
			const eventsKey = randomUUID(),
				eventsPath = join(identityDir, "kilo.sock");
			scopedKilo = await prepareKiloPlugin(env, identityDir, toolKey, {
				path: eventsPath,
				key: eventsKey,
			});
			if (scopedKilo) {
				kiloEvents = new KiloEvents(eventsPath, eventsKey);
				await kiloEvents.listen();
			}
		} catch (error) {
			kiloEvents?.close();
			await rm(identityDir, { recursive: true, force: true });
			throw error;
		}
		if (scopedKilo) mcpServers = [mcp];
	}
	if (options.harness === "codewhale") {
		try {
			env.CODEWHALE_MCP_CONFIG = await codewhaleMcpConfig(
				binary,
				cwd,
				env,
				identityDir,
				mcp,
			);
			mcpServers = [];
		} catch (error) {
			kiloEvents?.close();
			await rm(identityDir, { recursive: true, force: true });
			throw error;
		}
	}
	// dcode discovers its normal profile first and merges this explicit MCP
	// layer. Keep the name stable over resume and separate from the user's servers.
	if (
		options.harness === "deepagents-code" &&
		!args.some(
			(arg) => arg === "--no-mcp" || arg.split("=")[0] === "--mcp-config",
		)
	) {
		const name = `pulsar_managed_${createHash("sha256")
			.update(resolve(stateDir()))
			.digest("hex")
			.slice(0, 12)}`;
		const path = join(identityDir, "mcp.json");
		try {
			await writeFile(
				path,
				JSON.stringify({
					mcpServers: {
						[name]: {
							command: mcp.command,
							args: mcp.args,
							env: Object.fromEntries(
								mcp.env.map(({ name, value }) => [name, value]),
							),
						},
					},
				}),
				{ mode: 0o600, flag: "wx" },
			);
			args.push("--mcp-config", path);
			mcpServers = [];
		} catch (error) {
			kiloEvents?.close();
			await rm(identityDir, { recursive: true, force: true });
			throw error;
		}
	}
	let piSteering: PiAcpSteering | undefined;
	if (options.harness === "pi") {
		const path = join(identityDir, "pi");
		const candidate = new PiAcpSteering(path);
		try {
			await candidate.listen();
			env[PI_ACP_STEERING] = path;
			piSteering = candidate;
		} catch {
			candidate.close();
		}
	}
	const [program, launchArgs] = (options.harness === "mistral-vibe"
		? await vibeSteeringCommand(binary, args, cwd, env.PATH ?? "")
		: undefined) ?? [binary, args];
	// Windows: an npm-installed agent is a .cmd shim.
	const run = await platformCommandAsync(program, launchArgs, { env, cwd });
	const child = spawn(run.cmd, run.args, {
		cwd,
		env,
		...(run.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
		stdio: ["pipe", "pipe", "inherit"],
	});
	const ended = new Promise<{
		code: number | null;
		signal: NodeJS.Signals | null;
	}>((done) => child.once("exit", (code, signal) => done({ code, signal })));
	const bridge = new Bridge(
		{ ...options, cwd },
		identityPath,
		toolKey && (options.harness !== "kilo" || scopedKilo)
			? new AcpToolScopes(toolKey)
			: undefined,
		piSteering,
		undefined,
		kiloEvents,
		qwenScopes,
	);
	const stopController = new AbortController();
	let stopInput: (() => void) | undefined;
	const stopOutput = () => bridge.stopTerminalOutput();
	process.stdout.on("error", stopOutput);
	let stop: () => void = () => {};
	const stopped = new Promise<void>((done) => {
		stop = () => {
			stopController.abort();
			done();
		};
	});
	process.once("SIGTERM", stop);
	process.once("SIGINT", stop);
	process.once("SIGHUP", stop);
	const spawnError = new Promise<never>((_resolve, reject) =>
		child.once("error", reject),
	);
	try {
		await Promise.race([
			spawnError,
			new Promise<void>((done) => child.once("spawn", done)),
		]);
		stopController.signal.throwIfAborted();
		if (!child.pid) throw new Error("ACP agent did not start");
		await piSteering?.own(child.pid);
		const { connection, sessionId } = await bridge.start(
			ndJsonStream(
				Writable.toWeb(child.stdin),
				Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>,
				{ maxMessageBytes: 8 * 1024 * 1024 },
			),
			child.pid,
			stopController.signal,
			mcpServers,
		);
		if (connection.signal.aborted)
			throw new Error("ACP connection closed during startup");
		console.error(`ACP session ${sessionId}`);
		if (options.initialPrompt) bridge.enqueue({ text: options.initialPrompt });
		stopInput = readPromptLines((text) => bridge.enqueue({ text }));
		await Promise.race([
			stopped,
			spawnError,
			ended.then(({ code, signal }) => {
				throw new Error(`ACP agent exited (${signal ?? code})`);
			}),
			connection.closed.then(() => {
				throw new Error("ACP connection closed");
			}),
		]);
	} catch (error) {
		if (stopController.signal.aborted) return;
		if (
			error instanceof Error &&
			"code" in error &&
			error.code === -32000 &&
			/auth|missing api key/i.test(error.message)
		) {
			await options.onAuthenticationRequired?.();
			throw new Error(
				`${options.harness} requires authentication. ${options.harness === "antigravity" ? "Run agy acp --login" : "Sign in with its CLI"}, then start the ACP session again.`,
				{ cause: error },
			);
		}
		throw error;
	} finally {
		process.removeListener("SIGTERM", stop);
		process.removeListener("SIGINT", stop);
		process.removeListener("SIGHUP", stop);
		stopInput?.();
		try {
			await bridge.close();
		} finally {
			const killChild = (sig: NodeJS.Signals) => {
				if (run.windowsVerbatimArguments && child.pid) {
					killTree(child.pid, sig);
				} else {
					child.kill(sig);
				}
			};
			killChild("SIGTERM");
			const kill = setTimeout(() => killChild("SIGKILL"), 1000);
			try {
				if (child.pid) await ended;
			} finally {
				clearTimeout(kill);
				await rm(identityDir, { recursive: true, force: true });
				if (process.stdout.writableLength === 0)
					process.stdout.off("error", stopOutput);
			}
		}
	}
}

/** Keep only a bounded partial line even when stdin is a pipe. */
function readPromptLines(line: (text: string) => void): () => void {
	let fragments: Buffer[] = [];
	let bytes = 0;
	let oversized = false;
	const finish = () => {
		if (oversized) console.error("ACP prompt exceeds the size limit");
		else if (bytes)
			line(Buffer.concat(fragments, bytes).toString("utf8").replace(/\r$/, ""));
		fragments = [];
		bytes = 0;
		oversized = false;
	};
	const read = (chunk: Buffer) => {
		let start = 0;
		while (start < chunk.length) {
			const newline = chunk.indexOf(10, start);
			const end = newline === -1 ? chunk.length : newline;
			const length = end - start;
			if (!oversized && bytes + length <= MAX_PROMPT_BYTES) {
				if (length) fragments.push(Buffer.from(chunk.subarray(start, end)));
				bytes += length;
			} else {
				oversized = true;
				fragments = [];
			}
			if (newline === -1) break;
			finish();
			start = newline + 1;
		}
	};
	process.stdin.on("data", read);
	process.stdin.on("end", finish);
	return () => {
		process.stdin.off("data", read);
		process.stdin.off("end", finish);
		process.stdin.pause();
	};
}
