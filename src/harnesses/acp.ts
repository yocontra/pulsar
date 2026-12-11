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
import { pushEvent } from "../transcripts/summary.ts";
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
import { AcpChildren, AcpTurnStop } from "./acp-children.ts";
import { AcpCommandCatalog } from "./acp-commands.ts";
import {
	acpMessageChunk,
	acpTranscriptUpdate,
	nextChunkEnd,
} from "./acp-content.ts";
import {
	type AcpSelectorCommand,
	AcpSessionControls,
	isAcpSelectorCommand,
} from "./acp-controls.ts";
import { diracWhisperText } from "./acp-dirac-steering.ts";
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
import type { QwenSteeringInput } from "./acp-qwen-steering.ts";
import {
	AcpCompactions,
	conversationTitle,
	isCompactionUpdate,
} from "./acp-session-info.ts";
import {
	type AcpSteerHost,
	type AcpSteeringProtocol,
	type AcpSteerPrompt,
	type AcpSteerTurn,
	acpSteeringProtocol,
	checkDiracWhisper,
	type DiracInput,
	finishDiracWhisper,
	refusedPrompt,
	steerAntigravity,
	steerDirac,
	steerPi,
	steerProtocol,
	steerQwen,
	versionAtLeast,
} from "./acp-steering.ts";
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

const SETUP_MS = 30_000;
const PERM_MS = 120_000;
const MAX_QUEUE = 64;
const MAX_RECEIPTS = MAX_QUEUE * 4;
const MAX_PROMPT = 256 * 1024;
const MAX_SETUP = 1024 * 1024;
const MAX_REPLAY = 16 * 1024 * 1024;
const MAX_PERMS = 16;
const MAX_TEXT = 64 * 1024;

type Receipt = {
	method: "ack" | "nack" | "msg.nack" | "acp.pi.steer" | "acp.steer";
	params: unknown;
};
type ChildEditLoc = {
	child: string;
	call: string;
	offset: number;
	length: number;
};
type RootReplay = {
	childEditLocations?: ChildEditLoc[];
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
type Turn = AcpSteerTurn & {
	stop?: AcpTurnStop;
	replay?: RootReplay;
	confirmLaunch?: boolean;
	childSessionId?: string;
	delivered: boolean;
	printed: boolean;
	permissions: Map<string, () => void>;
	permissionScope?: symbol;
	block?: NonNullable<AcpSteerTurn["block"]> & { attachments?: AcpMediaRef[] };
};

const onAbort = (s: AbortSignal) =>
	new Promise<void>((done) =>
		s.aborted
			? done()
			: s.addEventListener("abort", () => done(), { once: true }),
	);
const isErrno = (e: unknown, code: string) =>
	(e as NodeJS.ErrnoException)?.code === code;
const TOOL_KEY_HARNESSES = new Set([
	"claude",
	"antigravity",
	"opencode",
	"kilo",
	"qwen",
]);
const UNSCOPED_HARNESSES = new Set(["dirac", "kimi", "kilo", "qwen"]);
const DEFERRED_MCP = new Set(["kimi", "kilo", "qwen"]);

function indexChildEdit(archive: string, loc: ChildEditLoc) {
	try {
		const dir = childEditDirectory(archive, loc.child);
		mkdirSync(dir, { recursive: true, mode: 0o700 });
		const temp = join(dir, `${randomUUID()}.tmp`);
		writeFileSync(temp, `${loc.offset}:${loc.length}`, {
			mode: 0o600,
			flag: "wx",
		});
		renameSync(temp, join(dir, loc.call));
	} catch (error) {
		console.error("ACP child edit index unavailable", error);
	}
}

interface AcpProviderAdapter {
	initCapabilities?(
		b: Bridge,
		info: InitializeResponse["agentInfo"],
		caps: AgentCapabilities | undefined,
	): void;
	bind?(
		b: Bridge,
		ctx: {
			init: InitializeResponse;
			sessionId: string;
			reqId?: string;
			cwd: string;
			conn: ClientConnection;
			mcp: McpServerStdio[];
			canResume: boolean;
			signal: AbortSignal;
		},
	): Promise<boolean | undefined> | boolean | undefined;
}

const PROVIDER_ADAPTERS: Record<string, AcpProviderAdapter> = {
	antigravity: {
		initCapabilities(b, info) {
			b.antigravityPromptSteering =
				info?.name === "Antigravity ACP Server" &&
				versionAtLeast(info.version, [1, 5, 18]);
			b.detachedActivity = "usage-settled";
		},
	},
	dirac: {
		initCapabilities(b, info, caps) {
			b.diracSteering =
				info?.name === "dirac" &&
				info.version === "0.6.3" &&
				caps?._meta?.["dev.dirac/whisper"] === true &&
				caps?._meta?.["dev.dirac/steering_status"] === true;
		},
	},
	qwen: {
		initCapabilities(b, info) {
			b.qwenSteering = info?.name === "qwen-code" && info.version === "0.29.1";
		},
		async bind(b, { init, sessionId }) {
			if (!b.qwenScopes) return false;
			if (
				init.agentInfo?.name === "qwen-code" &&
				versionAtLeast(init.agentInfo.version, [0, 29, 1])
			) {
				await b.qwenScopes.bind(sessionId, b.children!);
				return true;
			}
			await b.qwenScopes.retireBootstrap();
			b.qwenScopes.close();
			b.qwenScopes = undefined;
			return false;
		},
	},
	opencode: {
		bind(b, { init, mcp, canResume }) {
			if (
				init.agentInfo?.name === "OpenCode" &&
				b.capabilities?._meta?.[OPENCODE_CHILD_UPDATES] === true &&
				canResume
			) {
				b.bindAddressed(mcp, b.steeringProtocol === "host-owned", false);
				return true;
			}
		},
	},
	goose: {
		async bind(b, { init, sessionId, cwd }) {
			const v = init.agentInfo?.version;
			if (
				init.agentInfo?.name === "goose" &&
				(v === "1.61.0" || v === "1.61.1")
			) {
				const { GooseDelegates } = await import("./goose-delegates.ts");
				const addressed = b.bindAddressed([], false, true);
				b.gooseDelegates = new GooseDelegates(sessionId, cwd, (p, id, t) =>
					addressed.registerResident(p, id, t),
				);
			}
			return false;
		},
	},
	"mistral-vibe": {
		initCapabilities(b, info) {
			if (info?.name === "@mistralai/mistral-vibe")
				b.detachedActivity = "quiet";
		},
		async bind(b, { init, sessionId, reqId, signal }) {
			b.providerTurnUsage &&= init.agentInfo?.version === "3.1.5";
			if (b.providerTurnUsage) b.vibeUsage = new VibeAcpUsage();
			if (b.providerTurnUsage && init._meta?.[VIBE_CHILD_HISTORY] === true) {
				const { AcpChildReplay } = await import("./acp-child-replay.ts");
				b.vibeChildren = new AcpChildReplay(
					join(dirname(b.identityPath), "vibe-child-history.db"),
				);
				if (reqId)
					await b.vibeChildren.index("mistral-vibe", sessionId, signal);
			}
			return false;
		},
	},
	kilo: {
		async bind(b, { init, mcp, canResume }) {
			const ok =
				!!b.toolScopes &&
				(await rm(join(dirname(b.identityPath), "plugin-key")).then(
					() => false,
					(e) => isErrno(e, "ENOENT"),
				));
			if (
				ok &&
				canResume &&
				init.agentInfo?.name === "Kilo" &&
				init.agentInfo.version === "7.8.38"
			)
				b.bindAddressed(mcp, false, true);
			return ok && init.agentInfo?.name === "Kilo";
		},
	},
};

class Bridge implements AcpSteerHost {
	readonly daemon = new DaemonClient();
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
	private readonly setupBudget = {
		history: { count: 0, bytes: 0 },
		metadata: { count: 0, bytes: 0 },
		plans: { count: 0, bytes: 0 },
	};
	private rootReplay?: Turn & { replay: RootReplay };
	private readingRootReplay = false;
	private switchingConfig = false;
	private usageObserved = false;
	providerTurnUsage = false;
	vibeUsage?: VibeAcpUsage;
	vibeChildren?: AcpChildReplay;
	private readonly usageTurns: Array<{
		id: string;
		at: number;
		usage: NonNullable<ReturnType<typeof acpTurnUsage>>;
	}> = [];
	private sendingUsage?: Promise<void>;
	private usageReady = false;
	private conversationTitle: string | undefined;
	private usageWriter?: AcpUsageWriter;
	readonly options: AcpBridgeOptions;
	readonly identityPath: string;
	readonly queue: AcpSteerPrompt[] = [];
	readonly received = new Set<string>();
	private readonly receipts = new Map<string, Receipt>();
	private readonly app: ClientApp;
	private readonly flushingReceipts = new Set<string>();
	private terminalOutput = true;
	connection?: ClientConnection;
	sessionId?: string;
	private transcript?: number;
	turn?: Turn;
	children?: AcpChildren;
	private media?: AcpMediaWriter;
	private bufferedMediaBytes = 0;
	private readonly pendingToolMedia = new Map<string, TranscriptEvent>();
	private nativeMediaFlush?: Promise<void>;
	private readonly childInteractions = new Map<string, Turn>();
	detachedActivity?: "usage-settled" | "quiet";
	private detachedTimeout?: ReturnType<typeof setTimeout>;
	private detachedSettled = false;
	private draining?: Promise<void>;
	private steering?: Promise<void>;
	steeringProtocol?: AcpSteeringProtocol;
	antigravityPromptSteering = false;
	diracSteering = false;
	diracInput?: DiracInput;
	qwenSteering = false;
	qwenInput?: { item: QwenSteeringInput; prompt: AcpSteerPrompt; turn: Turn };
	private reconnect?: ReturnType<typeof setTimeout>;
	private retryMs = 500;
	stopping = false;
	private ready = false;
	gooseDelegates?: import("./goose-delegates.ts").GooseDelegates;
	private addressedChildren?: AcpAddressedChildren;
	private finishStartup!: () => void;
	private readonly startupFinished = new Promise<void>(
		(r) => (this.finishStartup = r),
	);
	private startupConfig = false;
	private firstPrompt = true;
	capabilities?: AgentCapabilities;
	private registration?: Registration;
	private ownsSession = false;
	readonly toolScopes?: AcpToolScopes;
	private readonly kiloEvents?: KiloEvents;
	qwenScopes?: QwenToolScopes;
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
		this.options = options;
		this.identityPath = identityPath;
		this.toolScopes = toolScopes;
		this.piSteering = piSteering;
		this.kap = kap;
		this.kiloEvents = kiloEvents;
		this.qwenScopes = qwenScopes;
		if (kap) {
			this.detachedActivity = "quiet";
			kap.onRootIdle = () => {
				if (this.turn && !this.turn.prompt) this.settleDetached(this.turn);
			};
		}
		if (kiloEvents) {
			kiloEvents.onStatus = (p, id, s, t) => this.kiloChildStatus(p, id, s, t);
			kiloEvents.deliveryEcho = (id, t) =>
				this.addressedChildren?.deliveryEcho(id, t) === true;
		}
		if (piSteering || options.harness === "dirac")
			this.steerOwner = `${process.pid}.${randomUUID()}`;
		if (piSteering)
			piSteering.onChange = () => {
				this.refreshCapabilities();
				this.drainQueue();
			};
		this.commands = new AcpCommandCatalog({
			harness: options.harness,
			cwd: options.cwd,
			home: options.env?.HOME,
		});
		this.app = new ClientApp()
			.onNotification(
				"opencode/session/child_update",
				(r: unknown) => r,
				({ params }) => {
					if (options.harness === "opencode" && this.ready && !this.stopping)
						this.addressedChildren?.observe(params);
				},
			)
			.onRequest("session/request_permission", ({ params, signal }) =>
				this.permission(params, signal),
			)
			.onRequest("elicitation/create", ({ params, signal }) =>
				this.elicitation(params, signal),
			)
			.onNotification("session/update", ({ params: { sessionId, update } }) =>
				this.onSessionUpdate(sessionId, normalizeAcpToolMedia(update)),
			);
		this.registerHandlers(options.harness);
		this.bindDaemon();
	}

	bindAddressed(
		servers: McpServerStdio[],
		hostOwned: boolean,
		resident: boolean,
	) {
		return (this.addressedChildren = new AcpAddressedChildren(
			this.sessionId!,
			this.children!,
			this.connection!,
			this.options.cwd,
			servers,
			hostOwned,
			resident,
		));
	}

	private registerHandlers(harness: string) {
		if (harness === "dirac") {
			this.app.onNotification(
				"dev.dirac/steering_status",
				(r: unknown) => r,
				({ params }) => {
					const p = params as {
						sessionId?: unknown;
						status?: unknown;
						steeringMessageId?: unknown;
					} | null;
					const inp = this.diracInput;
					if (
						!inp ||
						p?.sessionId !== this.sessionId ||
						p?.status !== "sent" ||
						typeof p.steeringMessageId !== "string" ||
						!/^\d{1,20}-\d{1,12}$/.test(p.steeringMessageId) ||
						inp.sent.size >= 32
					)
						return;
					if (!inp.sent.has(p.steeringMessageId))
						inp.sent.set(
							p.steeringMessageId,
							this.turn === inp.turn ? "injected" : "later",
						);
					void checkDiracWhisper(this);
				},
			);
		} else if (harness === "qwen") {
			this.app.onRequest(
				"craft/drainMidTurnQueue",
				(p: unknown) => p,
				({ params }) => {
					const active = this.qwenInput,
						turn = this.turn;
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
						this.flushBlock(turn);
						this.recordPrompt(active.prompt);
					}
					return reply;
				},
			);
		}
	}

	private bindDaemon() {
		const replyAsync = (
			ev: string,
			requestId: string,
			work: Promise<Record<string, unknown>>,
			errRes: string,
		) =>
			void work.then(
				(res) => this.notify(ev, { requestId, ...res }),
				(err) =>
					this.notify(ev, { requestId, result: errRes, detail: String(err) }),
			);
		this.daemon.on("control", (d) => {
			const { requestId, ...req } = d as {
				requestId: string;
				kind?: string;
				line?: string;
				mode?: string;
			};
			replyAsync("control_result", requestId, this.control(req), "failed");
		});
		this.daemon.on("interrupt", (d) => {
			const { requestId, childSessionId } = d as {
				requestId: string;
				childSessionId?: string;
			};
			replyAsync(
				"interrupt_result",
				requestId,
				this.cancel(childSessionId).then((result) => ({
					result,
					...(result === "pending" && {
						detail:
							"The provider has not confirmed that the turn was interrupted.",
					}),
				})),
				"unsupported",
			);
		});
		this.daemon.on("push", (d) => {
			const { message, text, images } = d as {
				images?: UploadedImage[];
				message?: { id?: string; priority?: string };
				text?: string;
			};
			const id = message?.id;
			if (
				typeof id !== "string" ||
				typeof text !== "string" ||
				message?.priority === "fyi" ||
				this.received.has(id)
			)
				return;
			if (this.receipts.has(id)) return void this.flushReceipt(id);
			this.enqueue({
				text,
				...(this.capabilities?.promptCapabilities?.image &&
					images?.length && { images }),
				messageId: id,
				...(message?.priority === "urgent" && { urgent: true }),
			});
		});
		this.daemon.on("wake", (d) => {
			const { requestId, sessionId, messageId, text, images, urgent } = d as {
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
				!this.ready ||
				this.stopping ||
				typeof sessionId !== "string" ||
				typeof text !== "string"
			)
				return reply(false);
			const started = () =>
				this.notify("wake_result", { requestId, started: true });
			if (this.kap && this.children?.announced(sessionId)) {
				let began = false,
					confirmed = false;
				void acpPrompt(text, images)
					.then(async (content) => {
						began = true;
						started();
						const out = await this.kap!.child(
							sessionId,
							content,
							urgent === true,
							() => {
								confirmed = true;
								reply(true);
							},
						);
						if (out === "busy") return reply(false, false, true);
						this.children?.finishPrompt(
							sessionId,
							out === "cancelled" ? "cancelled" : "end_turn",
						);
						if (!confirmed) reply(false, true);
					})
					.catch(() => !confirmed && reply(false, began));
			} else if (this.addressedChildren) {
				void this.addressedChildren.prompt(
					sessionId,
					messageId,
					text,
					images,
					reply,
					started,
					{ urgent: urgent === true },
				);
			} else reply(false);
		});
		this.daemon.onClose(() => {
			this.usageReady = false;
			this.reconnectLater();
		});
	}

	private onSessionUpdate(sessionId: string, update: SessionUpdate) {
		if (this.stopping) return;
		if (!this.ready) {
			if (
				this.startupConfig &&
				sessionId === this.sessionId &&
				update.sessionUpdate === "config_option_update"
			)
				this.controls.update(update);
			else this.bufferSetupUpdate(sessionId, update);
			return;
		}
		if (sessionId === this.sessionId || this.children?.announced(sessionId)) {
			this.toolScopes?.observe(sessionId, update);
			void this.gooseDelegates?.observe(sessionId, update);
		}
		if (this.addressedChildren?.directUpdate(sessionId, update)) return;
		if (this.childUpdate(sessionId, update)) return;
		if (sessionId === this.sessionId) this.sessionUpdate(update);
	}

	private flushBlock(turn: Turn) {
		this.writeBlock(turn);
		turn.block = undefined;
	}

	private async openSession(
		conn: ClientConnection,
		reqId: string | undefined,
		session: { cwd: string; mcpServers: McpServerStdio[] },
		startup: { cancellationSignal: AbortSignal; stopWaitingOnCancel: boolean },
		agentInfo: InitializeResponse["agentInfo"],
	) {
		const { harness } = this.options;
		const existing = reqId
			? await this.hasTranscript(acpTranscriptPath(harness, reqId))
			: false;
		const canResume = this.capabilities?.sessionCapabilities?.resume != null;
		const localOnly =
			agentInfo?.name === "deepagents-acp" && agentInfo.version === "0.0.1";
		const canLoad = this.capabilities?.loadSession === true && !localOnly;
		startup.cancellationSignal.throwIfAborted();
		let state: LoadSessionResponse | undefined;
		let sessionId: unknown = reqId;
		if (!reqId) {
			const opened = await conn.agent.request<NewSessionResponse>(
				"session/new",
				session,
				startup,
			);
			sessionId = opened?.sessionId;
			state = opened;
		} else {
			if (!canResume && localOnly)
				throw new Error(
					"This DeepAgents adapter keeps sessions in memory and cannot reopen them after restart",
				);
			if (!canResume && !canLoad)
				throw new Error(
					`${harness} does not advertise ACP session resume or load`,
				);
			const loads = canLoad && (!existing || !canResume);
			if (loads && !existing) {
				const path = acpTranscriptPath(harness, reqId);
				await ensureDir(dirname(path));
				const staged = `${path}.${randomUUID()}.tmp`;
				this.rootReplay = {
					replay: {
						path: staged,
						media: new AcpMediaWriter(path, "replay", MAX_REPLAY),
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
				state = await conn.agent.request<LoadSessionResponse>(
					loads ? "session/load" : "session/resume",
					{ ...session, sessionId: reqId },
					startup,
				);
			} finally {
				this.readingRootReplay = false;
			}
			if (
				state &&
				typeof state === "object" &&
				"sessionId" in state &&
				state.sessionId !== reqId
			)
				throw new Error(
					`${harness} returned a different session ID while reopening the conversation`,
				);
		}
		if (
			typeof sessionId !== "string" ||
			!sessionId ||
			sessionId.length > 200 ||
			sessionId.includes("%2F") ||
			/\p{Cc}/u.test(sessionId)
		)
			throw new Error("ACP returned an invalid session ID");
		return { sessionId, state, canResume, canLoad };
	}

	async start(
		stream: Stream | { open(app: ClientApp): ClientConnection },
		pid: number,
		stopSignal: AbortSignal,
		mcp: McpServerStdio[],
	) {
		const { harness, cwd, sessionId: reqId, settings, name } = this.options;
		const conn =
			"open" in stream ? stream.open(this.app) : this.app.connect(stream);
		this.connection = conn;
		const startup = {
			cancellationSignal: AbortSignal.any([
				stopSignal,
				AbortSignal.timeout(SETUP_MS),
			]),
			stopWaitingOnCancel: true,
		};
		const init = await conn.agent.request(
			"initialize",
			{
				protocolVersion: ACP_PROTOCOL_VERSION,
				clientCapabilities: {
					session: { compaction: {}, notices: {} },
					plan: {},
					elicitation: { form: {} },
					subagents: {},
					...(harness === "opencode" && {
						_meta: { [OPENCODE_CHILD_UPDATES]: true },
					}),
				},
				clientInfo: { name: "pulsar", version: VERSION },
			},
			startup,
		);
		if (init.protocolVersion !== ACP_PROTOCOL_VERSION)
			throw new Error(
				`Unsupported ACP protocol version ${init.protocolVersion}`,
			);
		this.capabilities = init.agentCapabilities;
		PROVIDER_ADAPTERS[harness]?.initCapabilities?.(
			this,
			init.agentInfo,
			this.capabilities,
		);
		this.steeringProtocol = this.kap ? "host-owned" : acpSteeringProtocol(init);

		const { sessionId, state, canResume, canLoad } = await this.openSession(
			conn,
			reqId,
			{ cwd, mcpServers: mcp },
			startup,
			init.agentInfo,
		);
		const path = acpTranscriptPath(harness, sessionId);
		if (!reqId && settings)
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
		if (init.agentInfo?.name === "pi-acp") this.piSteering?.bind(sessionId);

		this.controls.install(state);
		await this.configureStartup(conn, sessionId, startup.cancellationSignal);
		const git = await gitInfoAsync(cwd, { lane: "user" });
		this.checkLaunchSettings();
		await ensureDir(dirname(path));
		stopSignal.throwIfAborted();
		if (!reqId)
			this.transcript = await this.claimTranscript(path, sessionId, stopSignal);
		this.media = new AcpMediaWriter(path);
		this.children = new AcpChildren(
			harness,
			sessionId,
			() => {
				if (!this.ready || this.stopping) return;
				this.refreshCapabilities();
				this.notify("acp.children", {});
			},
			reqId ? await readAcpChildren(harness, sessionId) : undefined,
			this.media,
		);
		const agentName = init.agentInfo?.name ?? "";
		this.providerTurnUsage = supportsAcpTurnUsage(harness, agentName);
		const adapterBound = await PROVIDER_ADAPTERS[harness]?.bind?.(this, {
			init,
			sessionId,
			reqId,
			cwd,
			conn,
			mcp,
			canResume,
			signal: stopSignal,
		});
		const usageSession = { harness, sessionId };
		const prevUsage = reqId ? await loadAcpUsage(usageSession) : null;
		this.usageObserved = !!(prevUsage?.context || prevUsage?.cost);
		this.usageWriter = new AcpUsageWriter(usageSession, () => {
			if (this.usageObserved || this.stopping) return;
			this.usageObserved = true;
			this.refreshCapabilities();
		});
		if (reqId) this.checkLaunchSettings();
		const hasToolScope =
			!!this.toolScopes &&
			(adapterBound === true ||
				agentName === "@agentclientprotocol/claude-agent-acp" ||
				this.antigravityPromptSteering);
		this.registration = {
			harness,
			sessionId,
			pid,
			cwd,
			project: git.project,
			branch: git.branch,
			tags: [...autoTags(harness, git), ...envTags()],
			...(name && { name }),
			role: "extension",
			model: this.controls.model,
			meta: {
				acp: "1",
				...(this.kap && { kimiKap: "1" }),
				...(this.steerOwner &&
					(harness === "pi"
						? { acpPiOwner: this.steerOwner }
						: { acpSteerOwner: this.steerOwner })),
				acpResume: canResume || canLoad ? "1" : "0",
				...(hasToolScope && { acpToolScope: "1" }),
				acpQuestions: "1",
				acpImage: this.capabilities?.promptCapabilities?.image ? "1" : "0",
				...this.runtimeMeta(),
			},
		};
		stopSignal.throwIfAborted();
		await this.connectDaemon();
		delete this.registration.name;
		stopSignal.throwIfAborted();
		if (reqId) await this.openLoadedTranscript(path, stopSignal);
		const tmp = `${this.identityPath}.tmp`;
		await writeFile(tmp, JSON.stringify(this.registration), { mode: 0o600 });
		await rename(tmp, this.identityPath);
		this.ready = true;
		await this.kiloEvents?.bind(sessionId, this.children, !!reqId);
		this.children.persist();
		this.applySetupUpdates(sessionId);
		if (reqId && this.vibeChildren) {
			void conn.agent
				.request(
					VIBE_CHILD_RESTORE_METHOD,
					{ sessionId },
					{ cancellationSignal: stopSignal, stopWaitingOnCancel: true },
				)
				.catch(
					(e) =>
						!this.stopping &&
						console.error("Could not restore Vibe child history", e),
				);
		}
		this.finishStartup();
		this.refreshCapabilities();
		void this.commands.refresh().then(() => this.refreshCapabilities());
		this.drainQueue();
		return { sessionId, connection: conn };
	}

	private async hasTranscript(path: string) {
		const info = await lstat(path).catch((e) =>
			isErrno(e, "ENOENT") ? null : Promise.reject(e),
		);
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
					MAX_REPLAY,
					replay.media,
					this.options.env?.HOME,
				);
			}
			signal.throwIfAborted();
			try {
				await link(replay.path, path);
				replay.published = true;
				for (const loc of replay.childEditLocations ?? [])
					indexChildEdit(path, loc);
			} catch (e) {
				if (!isErrno(e, "EEXIST") || !(await this.hasTranscript(path))) throw e;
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
		try {
			return openSync(path, "ax", 0o600);
		} catch (e) {
			if (!isErrno(e, "EEXIST")) throw e;
			throw await this.reusedSessionId(sessionId);
		}
	}

	private async checkArchivePaths(paths: string[], sessionId: string) {
		for (const p of paths) {
			const exists = await lstat(p).then(
				() => true,
				(e) => (isErrno(e, "ENOENT") ? false : Promise.reject(e)),
			);
			if (exists) throw await this.reusedSessionId(sessionId);
		}
	}

	private async reusedSessionId(sessionId: string) {
		this.sessionId = undefined;
		const { harness } = this.options;
		const client = new DaemonClient();
		try {
			await client.connect(false);
			await client.call(
				"hello",
				{ protocol: PROTOCOL_VERSION, registration: { role: "cli" } },
				1000,
			);
			const live = (
				await client.call<PublicAgent[]>(
					"list",
					{ selector: `harness=${harness}` },
					1000,
				)
			).find((a) => a.harness === harness && a.sessionId === sessionId);
			if (live)
				return new RpcError(
					"session_claimed",
					`${live.id} is live in another process; a client may only speak as its own session`,
				);
		} catch {
		} finally {
			client.close();
		}
		return new RpcError(
			"session_claimed",
			`ACP returned a session ID that Pulsar has already recorded for ${harness}: ${sessionId}. Reopen the saved conversation with --resume if intended.`,
		);
	}

	private async configureStartup(
		conn: ClientConnection,
		sessionId: string,
		signal: AbortSignal,
	) {
		const { settings } = this.options;
		if (!settings) return;
		for (const p of this.setupUpdates.splice(0)) {
			if (
				p.sessionId === sessionId &&
				p.update.sessionUpdate === "config_option_update"
			) {
				this.setupBudget.metadata.count = Math.max(
					0,
					this.setupBudget.metadata.count - 1,
				);
				this.setupBudget.metadata.bytes = Math.max(
					0,
					this.setupBudget.metadata.bytes -
						Buffer.byteLength(JSON.stringify(p.update)),
				);
				this.controls.update(p.update);
			} else this.setupUpdates.push(p);
		}
		this.startupConfig = true;
		for (const kind of ["model", "effort"] as const) {
			const target = settings[kind];
			if (target === undefined) continue;
			signal.throwIfAborted();
			const res = await this.controls.select(
				conn.agent,
				sessionId,
				target,
				kind,
			);
			if (res.result !== "ok")
				throw new Error(
					`Could not confirm launch ${kind}: ${res.detail ?? "provider refused the setting"}`,
				);
		}
		this.checkLaunchSettings();
	}

	private async connectDaemon() {
		await this.daemon.connect(true);
		if (this.stopping) return this.daemon.close();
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
			this.usageReady = true;
			this.flushTurnUsage();
			await Promise.all(
				[...this.receipts.keys()].map((id) => this.flushReceipt(id)),
			);
		} catch (e) {
			this.daemon.close();
			throw e;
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
		if (!usage || this.usageTurns.length >= 256) return;
		this.usageTurns.push({ id: randomUUID(), at: Date.now(), usage });
		this.flushTurnUsage();
	}

	private flushTurnUsage() {
		if (this.sendingUsage || !this.daemon.connected || !this.usageTurns.length)
			return;
		this.sendingUsage = (async () => {
			while (this.usageReady && this.usageTurns[0]) {
				await this.daemon.call("acp.usage.turn", this.usageTurns[0], 4000);
				this.usageTurns.shift();
				if (!this.usageObserved) {
					this.usageObserved = true;
					this.refreshCapabilities();
				}
			}
		})()
			.catch(() => {})
			.finally(() => (this.sendingUsage = undefined));
	}

	receipt(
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

	unconfirmedHandoff(messageId: string, reason: string) {
		this.saveReceipt(messageId, {
			method: "msg.nack",
			params: { messageId, reason, unconfirmed: true },
		});
	}

	saveReceipt(messageId: string, receipt: Receipt) {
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
		} finally {
			this.flushingReceipts.delete(id);
			if (this.receipts.get(id) !== receipt) {
				const next = [...this.receipts.keys()].find(
					(k) => !this.flushingReceipts.has(k),
				);
				if (next) void this.flushReceipt(next);
			}
		}
	}

	enqueue(prompt: AcpSteerPrompt) {
		if (
			!prompt.text.trim() ||
			Buffer.byteLength(prompt.text) > MAX_PROMPT ||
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

	drainQueue() {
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
		const canSteer =
			this.steeringProtocol ||
			this.antigravityPromptSteering ||
			this.piSteering?.canSubmit ||
			(this.diracSteering && !this.diracInput) ||
			this.qwenSteering;
		if (
			turn?.providerPromptInFlight &&
			!turn.cancelled &&
			canSteer &&
			(this.steeringProtocol !== "goose" || turn.gooseRunId)
		) {
			const idx = this.queue.findIndex(
				(p) =>
					p.urgent &&
					!(this.piSteering?.ready && p.images?.length) &&
					(!this.diracSteering ||
						(!p.images?.length && diracWhisperText(p.text))),
			);
			if (idx >= 0) {
				const routes: Array<[unknown, () => Promise<void>]> = [
					[this.diracSteering, () => steerDirac(this, idx, turn)],
					[this.qwenSteering, () => steerQwen(this, idx, turn)],
					[
						this.antigravityPromptSteering,
						() => steerAntigravity(this, idx, turn),
					],
					[
						this.piSteering?.canSubmit,
						() => steerPi(this, idx, turn, this.piSteering!),
					],
					[true, () => steerProtocol(this, idx, turn)],
				];
				const delivery = routes.find(([ok]) => ok)![1]();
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

	private async drain() {
		const { connection, sessionId } = this;
		if (!connection || !sessionId) return;
		while (!this.stopping && !this.steering) {
			const prompt = this.queue.shift();
			if (!prompt) return;
			const confirmLaunch = this.firstPrompt && !!this.options.settings;
			if (confirmLaunch) {
				try {
					this.checkLaunchSettings();
				} catch (err) {
					const detail = (err as Error).message;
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
				if (result.stopReason === "cancelled")
					this.record({
						role: "system",
						kind: "system",
						subtype: "interrupted",
						text: "Turn stopped",
					});
			} catch (err) {
				if (turn.providerPromptInFlight) this.vibeUsage?.finish(null);
				this.writeBlock(turn);
				const detail = String(err).slice(0, MAX_TEXT);
				console.error(detail);
				this.record({ role: "system", kind: "system", text: detail });
				if (
					prompt.messageId &&
					turn.providerPromptInFlight &&
					!turn.delivered &&
					!refusedPrompt(err, sessionId)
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
				await this.settleTurn(turn, prompt);
			}
		}
	}

	private async settleTurn(turn: Turn, prompt: AcpSteerPrompt) {
		turn.providerPromptInFlight = false;
		turn.stop?.ended();
		const retained = this.diracInput;
		if (retained?.turn === turn) {
			await checkDiracWhisper(this);
			if (this.diracInput === retained) {
				retained.deadline = setTimeout(async () => {
					if (this.diracInput !== retained) return;
					await checkDiracWhisper(this);
					if (this.diracInput === retained)
						finishDiracWhisper(this, "uncertain");
				}, SETUP_MS);
				retained.deadline.unref?.();
			}
		}
		if (this.qwenInput) await this.qwenInput.item.finish();
		this.piSteering?.turnSettled();
		if (this.antigravityPromptSteering && this.steering) {
			await this.steering;
			this.writeBlock(turn);
		}
		for (const c of turn.permissions.values()) c();
		if (prompt.messageId) this.received.delete(prompt.messageId);
		this.turn = undefined;
		if (turn.printed) this.print("\n");
		if ((!this.queue.length && !this.steering) || this.stopping)
			this.notify("set_status", { status: "idle" });
		await this.flushNativeToolMedia();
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

	async cancel(childId?: string): Promise<InterruptResult> {
		const { connection } = this;
		if (!connection) return "not-running";
		if (childId !== undefined) {
			if (this.qwenScopes)
				return this.qwenScopes.stop(childId, (m, p) =>
					connection.agent.request(m, p, {
						cancellationSignal: AbortSignal.timeout(3000),
						stopWaitingOnCancel: true,
					}),
				);
			if (this.kap && this.children?.announced(childId))
				return this.kap.stopChild(childId);
			return (
				this.children?.cancel(childId, async () => {
					const sent = connection.agent.notify("session/cancel", {
						sessionId: childId,
					});
					this.cancelChildInteractions(childId);
					await sent;
				}) ?? "not-running"
			);
		}
		const { turn, sessionId } = this;
		if (!turn || !sessionId || (turn.prompt && !turn.providerPromptInFlight))
			return "not-running";
		turn.stop ??= new AcpTurnStop();
		return turn.stop.send(async () => {
			turn.cancelled = true;
			const sent = connection.agent.notify("session/cancel", { sessionId });
			void this.qwenInput?.item.finish();
			for (const c of turn.permissions.values()) c();
			await sent;
		});
	}

	private async permission(
		req: RequestPermissionRequest,
		signal: AbortSignal,
	): Promise<RequestPermissionResponse> {
		const cancelled = { outcome: { outcome: "cancelled" } } as const;
		const select = (optionId: string): RequestPermissionResponse => ({
			outcome: { outcome: "selected", optionId },
		});
		if (
			signal.aborted ||
			new Set(req.options.map((o) => o.optionId)).size !== req.options.length
		)
			return cancelled;
		const opt = (k: string) => req.options.find((o) => o.kind === k);
		const allowAlways = opt("allow_always"),
			allow = opt("allow_once") ?? allowAlways,
			deny = opt("reject_once");
		const { harness } = this.options;
		const owner =
			harness === "antigravity" && req.sessionId === this.sessionId
				? antigravityPermissionChild(req.toolCall.toolCallId)
				: undefined;
		const child = owner !== this.sessionId ? owner : undefined;
		const turn = this.turnForInteraction(
			child ?? req.sessionId,
			child !== undefined,
		);
		if (!turn) return cancelled;
		this.confirmDelivery(turn);
		if (
			harness === "antigravity" &&
			req.toolCall.toolCallId.startsWith("interaction_")
		) {
			const q = antigravityQuestion(req);
			if (!q) return cancelled;
			const ans = await this.interaction(turn, signal, {
				kind: "question",
				tool: "Antigravity question",
				prompt: q.prompt,
			});
			const chosen =
				ans?.answer?.kind === "question"
					? q.answer(ans.answer.answers)
					: undefined;
			return chosen ? select(chosen) : cancelled;
		}
		if (
			harness === "codex" &&
			req.toolCall.toolCallId.startsWith("plan-review:")
		) {
			const prompt = codexAcpPlan(req);
			if (!prompt) return cancelled;
			const res = await this.interaction(turn, signal, {
				kind: "plan",
				tool: "plan_review",
				prompt,
			});
			return !signal.aborted && !turn.cancelled && res?.answer?.kind === "plan"
				? select(res.answer.choice)
				: cancelled;
		}
		const pending = turn.childSessionId
			? this.children?.permissionInput(
					turn.childSessionId,
					req.toolCall.toolCallId,
				)
			: this.tools.permissionInput(
					req.toolCall.toolCallId,
					turn.permissionScope,
				);
		const args = permissionArguments(req.toolCall) ?? pending?.input;
		const protocolKind = req.toolCall.kind ?? pending?.kind;
		if (!allow || args == null) return deny ? select(deny.optionId) : cancelled;
		const res = await this.interaction(turn, signal, {
			kind: "permission",
			tool:
				req.toolCall.title ?? pending?.title ?? req.toolCall.kind ?? "ACP tool",
			sessionRules: allowAlways ? [allowAlways.name] : null,
			input: {
				arguments: args,
				option: allow.name,
				...(protocolKind && { protocolKind }),
			},
		});
		if (signal.aborted || turn.cancelled) return cancelled;
		if (res?.decision === "allow-session" && allowAlways)
			return select(allowAlways.optionId);
		if (res?.decision === "allow-once") return select(allow.optionId);
		return deny ? select(deny.optionId) : cancelled;
	}

	private async elicitation(
		req: CreateElicitationRequest,
		signal: AbortSignal,
	): Promise<CreateElicitationResponse> {
		if (!("sessionId" in req)) return { action: "cancel" };
		const form = elicitationQuestions(req);
		const turn = form ? this.turnForInteraction(req.sessionId) : undefined;
		if (!form || !turn) return { action: "cancel" };
		this.confirmDelivery(turn);
		const ans = await this.interaction(turn, signal, {
			kind: "question",
			tool: "ACP question",
			prompt: form.prompt,
		});
		if (ans?.answer?.kind === "cancel") return { action: "decline" };
		const content =
			ans?.answer?.kind === "question"
				? form.answer(ans.answer.answers)
				: undefined;
		return content ? { action: "accept", content } : { action: "cancel" };
	}

	private async interaction(
		turn: Turn,
		signal: AbortSignal,
		request: Pick<InteractionRequest, "kind" | "tool"> &
			Partial<Pick<InteractionRequest, "input" | "prompt" | "sessionRules">>,
	): Promise<InteractionResult | null> {
		const childCount = [...this.childInteractions.values()].reduce(
			(n, t) => n + t.permissions.size,
			0,
		);
		if (
			signal.aborted ||
			!this.daemon.connected ||
			turn.permissions.size >= MAX_PERMS ||
			(turn.childSessionId && childCount >= MAX_PERMS)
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
			const res = await Promise.race([
				stopped,
				this.daemon
					.call<{ result: InteractionResult | null }>(
						"interaction.ask",
						{ ref, ...scope, ...request, timeoutMs: PERM_MS },
						PERM_MS + 1000,
					)
					.catch(() => null),
			]);
			return turn.cancelled ? null : (res?.result ?? null);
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
				setImmediate(
					() =>
						this.detachedSettled &&
						!turn.permissions.size &&
						this.finishDetached(turn),
				);
		}
	}

	private bufferRootReplay(
		sessionId: string,
		raw: SessionUpdate,
		update: SessionUpdate,
	): boolean {
		if (sessionId !== this.options.sessionId) return false;
		const turn = this.rootReplay;
		if (!this.readingRootReplay || !turn) return true;
		const { replay } = turn;
		if (replay.error || replay.full) return true;
		try {
			if (
				update.sessionUpdate === "compaction_update" ||
				update.sessionUpdate === "compaction_summary_chunk"
			) {
				this.recordCompaction(sessionId, update, turn);
				return true;
			}
			if (Buffer.byteLength(JSON.stringify(update)) > MAX_SETUP) {
				this.flushBlock(turn);
				replay.partial = true;
			} else {
				const t = raw.sessionUpdate;
				const att =
					"content" in raw &&
					(t === "user_message_chunk" ||
						t === "agent_thought_chunk" ||
						t === "agent_message_chunk")
						? replay.media.save(raw.content)
						: null;
				const toolMedia =
					t === "tool_call" || t === "tool_call_update"
						? acpToolMedia(raw, replay.media)
						: undefined;
				this.update(turn, update, att, toolMedia);
			}
		} catch (e) {
			replay.error = new Error("ACP history replay write failed", { cause: e });
		}
		return true;
	}

	private bufferSetupUpdate(sessionId: string, raw: SessionUpdate) {
		let pendingMedia = 0;
		const update = acpTranscriptUpdate(raw, (encoded) => {
			if (
				(sessionId === this.options.sessionId &&
					raw.sessionUpdate !== "session_message" &&
					raw.sessionUpdate !== "session_message_chunk") ||
				encoded.length + pendingMedia + this.bufferedMediaBytes > MAX_SETUP / 2
			)
				return false;
			pendingMedia += encoded.length;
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
			case "compaction_update":
			case "compaction_summary_chunk":
				if (this.bufferRootReplay(sessionId, raw, update)) return;
				break;
			case "plan":
			case "plan_update":
			case "plan_removed": {
				budget = this.setupBudget.plans;
				key = planKey(sessionId, update);
				const idx = this.setupUpdates.findIndex((x) => x.plan?.key === key);
				if (idx >= 0) {
					budget.count--;
					budget.bytes -= this.setupUpdates[idx]!.plan!.bytes;
					this.setupUpdates.splice(idx, 1);
				}
				break;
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
		if (budget.count >= 200 || budget.bytes + bytes > MAX_SETUP) {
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
		this.bufferedMediaBytes += pendingMedia;
		this.setupUpdates.push({
			sessionId,
			update,
			...(key && { plan: { key, bytes } }),
		});
	}

	private applySetupUpdates(sessionId: string) {
		for (const p of this.setupUpdates.splice(0)) {
			if (this.childUpdate(p.sessionId, p.update) || p.sessionId !== sessionId)
				continue;
			const t = p.update.sessionUpdate;
			if (
				t === "session_info_update" ||
				t === "compaction_update" ||
				t === "usage_update" ||
				isPlanUpdate(p.update)
			)
				this.sessionUpdate(p.update);
			else this.controls.update(p.update);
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
							...(!root && { childSessionId: sessionId }),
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
				this.children?.update(sessionId, update, (ev) => this.record(ev)) ??
				false;
			if (
				this.kap &&
				update.sessionUpdate === "subagent_update" &&
				this.children?.ownedBy(update.sessionId, sessionId)
			)
				this.children.setPromptable(update.sessionId, true);
			return used;
		} catch (e) {
			console.error("ACP child update could not be recorded", e);
			return (
				sessionId !== this.sessionId ||
				update.sessionUpdate === "subagent_update"
			);
		}
	}

	private runtimeMeta() {
		const commands = this.commands.list(this.controls.catalog());
		return {
			...(this.conversationTitle !== undefined && {
				acpTitle: this.conversationTitle,
			}),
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

	refreshCapabilities() {
		const { registration } = this;
		if (!registration || this.stopping) return;
		const next = this.runtimeMeta();
		if (
			registration.model === this.controls.model &&
			Object.entries(next).every(([k, v]) => registration.meta?.[k] === v)
		)
			return;
		registration.model = this.controls.model;
		registration.meta = { ...registration.meta, ...next };
		this.notify("hello", {
			protocol: PROTOCOL_VERSION,
			version: VERSION,
			registration,
		});
	}

	private sessionUpdate(update: SessionUpdate) {
		const t = update.sessionUpdate;
		if (t === "user_message_chunk")
			this.vibeUsage?.userMessage(update.messageId);
		if (t === "session_info_update") {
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
				this.flushBlock(this.turn);
			}
			this.record(event);
		} else if (isCompactionUpdate(update) && this.sessionId) {
			this.recordCompaction(this.sessionId, update, this.turn);
		} else if (this.controls.update(update)) {
			this.refreshCapabilities();
		} else if (t === "usage_update") {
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
				t === "agent_message_chunk" ||
				t === "agent_thought_chunk" ||
				(t === "user_message_chunk" && this.detachedActivity === "quiet")
			) {
				if (acpMessageChunk(update.content))
					this.update(this.detachedTurn(), update);
			} else if (
				this.detachedActivity === "quiet" &&
				t === "tool_call" &&
				(update.status === "pending" || update.status === "in_progress")
			) {
				this.update(this.detachedTurn(), update);
			} else if (
				t === "tool_call" ||
				(t === "tool_call_update" && this.tools.has(update.toolCallId))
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
		if (turn) this.flushBlock(turn);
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
			const turn =
				this.childInteractions.get(sessionId) ??
				(this.childInteractions.size < MAX_PERMS
					? {
							childSessionId: sessionId,
							cancelled: false,
							delivered: true,
							printed: false,
							permissions: new Map(),
						}
					: undefined);
			return turn?.cancelled ? undefined : turn;
		}
		if (sessionId !== this.sessionId || this.turn?.cancelled) return;
		return (
			this.turn ?? (this.detachedActivity ? this.detachedTurn() : undefined)
		);
	}

	private cancelChildInteractions(sessionId: string) {
		const turn = this.childInteractions.get(sessionId);
		if (!turn) return;
		turn.cancelled = true;
		for (const c of turn.permissions.values()) c();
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
		this.detachedTimeout = setTimeout(() => this.settleDetached(turn), 30_000);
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

	private async resolveToolScope(req: {
		lineage?: unknown;
		callId?: unknown;
		proof?: unknown;
		tool?: unknown;
	}) {
		const unsupported = { result: "unsupported" } as const;
		const { harness } = this.options;
		if (harness === "qwen") {
			const sid = await this.qwenScopes?.consume(
				req.callId,
				req.proof,
				req.tool,
			);
			return sid ? { result: "ok", sessionId: sid } : unsupported;
		}
		if (harness === "kilo") {
			const path = req.lineage;
			if (
				!kiloLineage(path) ||
				path[0] !== this.sessionId ||
				!this.children ||
				this.toolScopes?.consumeHostClaim(
					JSON.stringify(path),
					req.callId,
					req.proof,
					req.tool,
					OPENCODE_SESSION_ID,
				) !== path.at(-1)
			)
				return unsupported;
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
				if (!this.children.ownedBy(id, parent)) return unsupported;
			}
			if (path.length > 1) await this.children.flush();
			return { result: "ok", sessionId: path.at(-1) };
		}
		if (
			harness === "antigravity" ||
			(this.addressedChildren && !this.gooseDelegates)
		) {
			const sid = this.toolScopes?.consumeHostClaim(
				this.sessionId!,
				req.callId,
				req.proof,
				req.tool,
				this.addressedChildren ? OPENCODE_SESSION_ID : undefined,
			);
			if (this.addressedChildren && sid !== this.sessionId) {
				if (!sid || !this.children?.announced(sid)) return unsupported;
				await this.children.flush();
			}
			return sid ? { result: "ok", sessionId: sid } : unsupported;
		}
		const sid = this.toolScopes?.consume(req.callId, req.proof, req.tool);
		if (sid === this.sessionId) return { result: "ok", sessionId: sid };
		if (sid && this.children?.announced(sid)) {
			await this.children.flush();
			return { result: "ok", sessionId: sid };
		}
		return unsupported;
	}

	private async control(req: {
		lineage?: unknown;
		callId?: unknown;
		proof?: unknown;
		tool?: unknown;
		childSessionId?: unknown;
		kind?: string;
		line?: string;
		mode?: string;
	}) {
		if (!this.ready && !this.stopping) {
			if (req.kind === "mode.get" || req.kind === "commands")
				await this.startupFinished;
			else return { result: "busy", detail: "The ACP session is starting." };
		}
		const unavailable = {
			result: "unsupported",
			detail: "The ACP session is unavailable.",
		} as const;
		if (!this.ready || !this.connection || !this.sessionId || this.stopping)
			return unavailable;
		if (req.childSessionId !== undefined) {
			if (
				typeof req.childSessionId !== "string" ||
				!this.children?.announced(req.childSessionId) ||
				(req.kind !== "commands" &&
					!(req.kind === "command" && typeof req.line === "string"))
			)
				return { result: "unsupported" };
			const lineArg = req.kind === "commands" ? undefined : req.line;
			return (
				(this.kap
					? this.kap.childCommand(req.childSessionId, lineArg)
					: this.addressedChildren?.command(req.childSessionId, lineArg)) ?? {
					result: "unsupported",
				}
			);
		}
		if (req.kind === "acp.tool.scope") return this.resolveToolScope(req);
		const line =
			req.kind === "command" && typeof req.line === "string" ? req.line : null;
		const name =
			line && /^\/([A-Za-z0-9][A-Za-z0-9:_.-]{0,127})(?: |$)/.exec(line)?.[1];
		if (req.kind === "commands" || req.kind === "command") {
			await this.commands.refresh(
				!!(
					name &&
					this.commands.list(this.controls.catalog()).get(name)?.revalidateSkill
				),
			);
			if (this.stopping) return unavailable;
			this.refreshCapabilities();
		}
		const modes = this.controls.selection;
		const busy =
			!!this.turn ||
			!!this.steering ||
			this.switchingConfig ||
			this.queue.length > 0;
		const busyDetail = busy
			? { detail: "Wait for the current ACP operation to finish." }
			: {};
		const busyRes = {
			result: "busy" as const,
			detail: "Wait for the current ACP operation to finish.",
		};
		if (req.kind === "mode.get")
			return {
				result: "ok",
				mode: modes?.current ?? null,
				modes: this.controls.modeChoices(),
				canSwitch: !busy && !!modes?.modes.length,
				...busyDetail,
			};
		if (req.kind === "commands") {
			const entries = [...this.commands.list(this.controls.catalog()).values()];
			return {
				result: "ok",
				commands: entries.map(({ entry }) => entry),
				runnable: !busy && entries.length > 0,
				...busyDetail,
			};
		}
		if (req.kind === "mode.set" && typeof req.mode === "string")
			return busy ? busyRes : this.selectConfig(req.mode, "mode");
		if (line === null)
			return { result: "unsupported", detail: "Unknown ACP control request." };
		if (!name || line.length > 4000 || /\p{Cc}/u.test(line))
			return { result: "unsupported", detail: "Invalid ACP command." };
		const args = line.slice(name.length + 1).trim();
		if (isAcpSelectorCommand(name)) {
			const choices = this.controls.commandChoices(name);
			const native = this.controls.commands.find((e) => e.name === name);
			if (choices.length) {
				if (args && this.controls.hasChoice(name, args))
					return busy ? busyRes : this.selectConfig(args, name);
				if (!native || (args && !(name === "effort" && native.args)))
					return {
						result: "unsupported",
						detail: this.controls.commandHelp(name),
					};
			}
		}
		const cmd = this.commands.list(this.controls.catalog()).get(name);
		if (!cmd)
			return {
				result: "unsupported",
				detail: "The session does not have this ACP command or skill.",
			};
		if (busy) return busyRes;
		this.enqueue({
			text: line,
			command: true,
			...(cmd.skillPath && {
				providerText: antigravitySkillPrompt(cmd.skillPath, args),
			}),
		});
		return { result: "ok" };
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

	recordSteeredPrompt(owner: AcpSteerTurn, prompt: AcpSteerPrompt) {
		if (this.turn === owner && owner.providerPromptInFlight) {
			this.confirmDelivery(owner as Turn);
			this.flushBlock(owner as Turn);
		}
		this.recordPrompt(prompt);
	}

	recordTurnPrompt(turn: AcpSteerTurn) {
		if (!turn.prompt || turn.promptRecorded) return;
		this.recordPrompt(turn.prompt);
		turn.promptRecorded = true;
	}

	stopTerminalOutput() {
		this.terminalOutput = false;
	}

	private print(text: string) {
		if (this.terminalOutput && process.stdout.writableLength < 256 * 1024)
			process.stdout.write(text.slice(0, MAX_TEXT));
	}

	async preparePrompt(prompt: AcpSteerPrompt) {
		const content = await acpPrompt(
			prompt.providerText ?? prompt.text,
			prompt.images,
		);
		if (prompt.images?.length)
			prompt.verifiedImages = content.filter((b) => b.type === "image");
		return content;
	}

	recordPrompt(prompt: AcpSteerPrompt) {
		const acpImages = prompt.verifiedImages?.flatMap(
			(b) => this.media?.save(b) ?? [],
		);
		delete prompt.verifiedImages;
		const parsed = prompt.messageId ? parsePush(prompt.text) : null;
		const media = acpImages?.length ? { acpImages } : undefined;
		if (parsed) {
			const { id: _, ts: __, ...event } = pushEvent({ id: "", ts: 0 }, parsed);
			this.record({ ...event, ...media });
		} else {
			this.record({
				role: "user",
				kind: "text",
				text: prompt.text,
				...media,
				...(prompt.command && { subtype: "command" }),
			});
		}
	}

	private update(
		turn: Turn,
		update: SessionUpdate,
		preparedMedia?: AcpMediaRef | null,
		replayToolMedia?: AcpMediaRef[],
	) {
		const t = update.sessionUpdate;
		if (
			t === "agent_message_chunk" ||
			t === "agent_thought_chunk" ||
			(t === "user_message_chunk" &&
				!turn.prompt &&
				(turn.replay || this.detachedActivity === "quiet"))
		) {
			this.confirmDelivery(turn);
			const text = acpMessageChunk(update.content);
			const att = turn.replay
				? preparedMedia
				: this.media?.save(update.content);
			if (!text) return;
			const kind =
				t === "user_message_chunk"
					? "user"
					: t === "agent_thought_chunk"
						? "thinking"
						: "text";
			if (kind === "text" && !turn.replay) turn.printed = true;
			if (
				turn.block?.kind !== kind ||
				turn.block.messageId !== update.messageId ||
				(att && (turn.block.attachments?.length ?? 0) >= 32)
			)
				this.flushBlock(turn);
			const limit = MAX_TEXT / 2;
			let offset = 0;
			while (offset < text.length) {
				const block = (turn.block ??= {
					id: randomUUID(),
					kind,
					messageId: update.messageId,
					text: "",
					lastWrite: 0,
					written: 0,
				});
				if (att && offset === 0) (block.attachments ??= []).push(att);
				const end = nextChunkEnd(text, offset, limit - block.text.length);
				const part = text.slice(offset, end);
				if (kind === "text" && !turn.replay) this.print(part);
				block.text += part;
				offset = end;
				if (offset < text.length || block.text.length === limit)
					this.flushBlock(turn);
				else if (!turn.replay && Date.now() - block.lastWrite >= 250)
					this.writeBlock(turn);
			}
			return;
		}
		if (t !== "tool_call" && t !== "tool_call_update") return;
		this.confirmDelivery(turn);
		if (t === "tool_call" || turn.replay) this.flushBlock(turn);
		if (turn.replay) {
			for (const ev of turn.replay.tools.apply(
				update,
				this.options.harness,
				false,
				undefined,
				replayToolMedia,
			))
				this.record(ev, turn.replay);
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
		scope?: symbol,
	) {
		for (const ev of this.tools.apply(
			update,
			this.options.harness,
			false,
			scope,
			this.media ? acpToolMedia(update, this.media) : undefined,
		)) {
			const row = { ...ev, ts: Date.now() };
			this.record(row);
			if (
				this.options.harness !== "antigravity" ||
				ev.kind !== "tool_result" ||
				!ev.tool
			)
				continue;
			const id = ev.tool.callId;
			this.pendingToolMedia.delete(id);
			if (this.pendingToolMedia.size < 256 && confirmedToolMedia(ev))
				this.pendingToolMedia.set(id, row);
		}
		if (!this.turn) void this.flushNativeToolMedia();
	}

	private flushNativeToolMedia(): Promise<void> | undefined {
		if (this.nativeMediaFlush) return this.nativeMediaFlush;
		const session = this.sessionId,
			writer = this.media;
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
		})().finally(() => (this.nativeMediaFlush = undefined));
		return this.nativeMediaFlush;
	}

	writeBlock(turn: AcpSteerTurn) {
		const block = (turn as Turn).block;
		if (!block || block.written === block.text.length) return;
		this.record(
			{
				role: block.kind === "user" ? "user" : "assistant",
				kind: block.kind === "user" ? "text" : block.kind,
				text: block.text,
				id: block.id,
				...(block.attachments?.length && { acpImages: block.attachments }),
			},
			(turn as Turn).replay,
		);
		block.written = block.text.length;
		block.lastWrite = Date.now();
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
			const { harness, sessionId: optSessionId } = this.options;
			const session = this.sessionId ?? optSessionId;
			const scope =
				harness === "antigravity"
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
			if (replay && replay.bytes + length > MAX_REPLAY - (notice ? 0 : 1024)) {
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
				const loc = { ...scope, offset, length };
				if (replay) (replay.childEditLocations ??= []).push(loc);
				else indexChildEdit(acpTranscriptPath(harness, session), loc);
			}
			if (replay) {
				if (bytes !== length)
					throw new Error("Incomplete ACP transcript write");
				replay.bytes += bytes;
			}
		} catch (e) {
			if (replay) throw e;
			console.error("ACP transcript write failed", e);
		}
	}

	async close() {
		this.stopping = true;
		this.piSteering?.close();
		this.kiloEvents?.close();
		this.qwenScopes?.close();
		this.vibeChildren?.close();
		this.vibeChildren = undefined;
		await checkDiracWhisper(this);
		finishDiracWhisper(this, "uncertain");
		void this.qwenInput?.item.finish();
		this.finishStartup();
		for (const id of this.childInteractions.keys())
			this.cancelChildInteractions(id);
		clearTimeout(this.reconnect);
		clearTimeout(this.detachedTimeout);
		for (const p of this.queue)
			if (p.messageId)
				this.receipt(p.messageId, false, "ACP session closed before delivery");
		if (this.turn) {
			this.turn.cancelled = true;
			for (const c of this.turn.permissions.values()) c();
			if (!this.turn.prompt) this.writeBlock(this.turn);
		}
		const { connection } = this;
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
			} else if (this.turn) void this.cancel().catch(() => {});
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

async function prepareStdioTransport(
	options: AcpBridgeOptions,
	binary: string,
	args: string[],
	cwd: string,
	env: NodeJS.ProcessEnv,
	identityDir: string,
	mcp: McpServerStdio,
	toolKey?: string,
) {
	let mcpServers = DEFERRED_MCP.has(options.harness) ? [] : [mcp];
	let qwenScopes: QwenToolScopes | undefined,
		scopedKilo = false,
		kiloEvents: KiloEvents | undefined,
		piSteering: PiAcpSteering | undefined;
	if (options.harness === "qwen" && toolKey) {
		qwenScopes = new QwenToolScopes(identityDir, toolKey);
		if (await qwenScopes.start(env)) mcpServers = [mcp];
	} else if (options.harness === "kilo" && toolKey) {
		const key = randomUUID(),
			path = join(identityDir, "kilo.sock");
		scopedKilo = await prepareKiloPlugin(env, identityDir, toolKey, {
			path,
			key,
		});
		if (scopedKilo) {
			kiloEvents = new KiloEvents(path, key);
			await kiloEvents.listen();
			mcpServers = [mcp];
		}
	} else if (options.harness === "codewhale") {
		env.CODEWHALE_MCP_CONFIG = await codewhaleMcpConfig(
			binary,
			cwd,
			env,
			identityDir,
			mcp,
		);
		mcpServers = [];
	} else if (
		options.harness === "deepagents-code" &&
		!args.some((a) => a === "--no-mcp" || a.split("=")[0] === "--mcp-config")
	) {
		const name = `pulsar_managed_${createHash("sha256").update(resolve(stateDir())).digest("hex").slice(0, 12)}`;
		const path = join(identityDir, "mcp.json");
		await writeFile(
			path,
			JSON.stringify({
				mcpServers: {
					[name]: {
						command: mcp.command,
						args: mcp.args,
						env: Object.fromEntries(mcp.env.map((e) => [e.name, e.value])),
					},
				},
			}),
			{ mode: 0o600, flag: "wx" },
		);
		args.push("--mcp-config", path);
		mcpServers = [];
	} else if (options.harness === "pi") {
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
	return { mcpServers, qwenScopes, scopedKilo, kiloEvents, piSteering };
}

export async function runAcpBridge(options: AcpBridgeOptions): Promise<void> {
	const [binary, ...args] = options.command;
	if (!binary) throw new Error("An ACP command is required");
	const cwd = resolve(options.cwd);
	const useKap =
		options.harness === "kimi" &&
		(await import("./kimi-kap-owner.ts").then((o) =>
			options.sessionId
				? o.isKimiKapOwner(options.sessionId)
				: o.newKimiKapOwner(options.command, cwd, {
						...process.env,
						...options.env,
						[ACP_IDENTITY_ENV]: ACP_UNSCOPED_SHELL,
					}),
		));
	const identityDir = await mkdtemp(join(tmpdir(), "pulsar-acp-"));
	const identityPath = join(identityDir, "session.json");
	const toolKey = TOOL_KEY_HARNESSES.has(options.harness)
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
		[ACP_IDENTITY_ENV]: UNSCOPED_HARNESSES.has(options.harness)
			? ACP_UNSCOPED_SHELL
			: identityPath,
	};

	const runLifecycle = async (
		bridge: Bridge,
		ctrl: AbortController,
		start: () => Promise<{
			connection: ClientConnection;
			races: Promise<unknown>[];
		}>,
		cleanup: () => Promise<void>,
	) => {
		const unwatch = watchStopSignals(() => ctrl.abort());
		let stopInput: (() => void) | undefined;
		try {
			const { connection, races } = await start();
			if (options.initialPrompt)
				bridge.enqueue({ text: options.initialPrompt });
			stopInput = readPromptLines((text) => bridge.enqueue({ text }));
			await Promise.race([onAbort(ctrl.signal), ...races, connection.closed]);
		} finally {
			unwatch();
			stopInput?.();
			await cleanup();
		}
	};

	if (useKap) {
		const ctrl = new AbortController();
		let client: import("./kimi-kap-client.ts").KimiKapClient | undefined,
			bridge: Bridge | undefined,
			kap: KimiKapAgent | undefined;
		let fallback = false;
		try {
			const [
				{ KimiKapClient },
				{ KimiKapAgent },
				{ kimiKapPath, markKimiKapOwner },
			] = await Promise.all([
				import("./kimi-kap-client.ts"),
				import("./kimi-kap-agent.ts"),
				import("./kimi-kap-owner.ts"),
			]);
			const hostPath = await kimiKapPath(identityDir, env.PATH);
			client = await KimiKapClient.start(
				binary,
				cwd,
				{ ...env, PATH: hostPath, [ACP_IDENTITY_ENV]: ACP_UNSCOPED_SHELL },
				ctrl.signal,
			);
			kap = new KimiKapAgent(client, cwd, markKimiKapOwner);
			bridge = new Bridge(
				{ ...options, cwd },
				identityPath,
				undefined,
				undefined,
				kap,
			);
			const activeBridge = bridge,
				activeKap = kap,
				activeClient = client;
			await runLifecycle(
				activeBridge,
				ctrl,
				async () => {
					const { connection, sessionId } = await activeBridge.start(
						{ open: (app) => app.connect(activeKap.app) },
						activeClient.pid,
						ctrl.signal,
						[],
					);
					const { KimiKapSender } = await import("./kimi-kap-sender.ts");
					activeKap.sender = new KimiKapSender((req) =>
						activeBridge.confirmKimiSend(req),
					);
					console.error(`Kimi KAP session ${sessionId}`);
					return { connection, races: [activeClient.closed] };
				},
				async () => {
					activeKap.close();
					await activeKap.sender?.close();
					await activeBridge.close();
					await activeClient.close();
				},
			);
			if (!ctrl.signal.aborted) throw new Error("Kimi managed owner closed");
		} catch (e) {
			if (client || options.sessionId || ctrl.signal.aborted) throw e;
			fallback = true;
		} finally {
			if (!client) {
				kap?.close();
				await kap?.sender?.close();
				await bridge?.close();
			}
			if (!fallback) await rm(identityDir, { recursive: true, force: true });
		}
		if (!fallback) return;
	}

	const { mcpServers, qwenScopes, scopedKilo, kiloEvents, piSteering } =
		await prepareStdioTransport(
			options,
			binary,
			args,
			cwd,
			env,
			identityDir,
			mcp,
			toolKey,
		);
	let cleanupOwned = false;
	try {
		const [program, launchArgs] = (options.harness === "mistral-vibe"
			? await vibeSteeringCommand(binary, args, cwd, env.PATH ?? "")
			: undefined) ?? [binary, args];
		const run = await platformCommandAsync(program, launchArgs, { env, cwd });
		const child = spawn(run.cmd, run.args, {
			cwd,
			env,
			...(run.windowsVerbatimArguments && { windowsVerbatimArguments: true }),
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
		cleanupOwned = true;
		const ctrl = new AbortController();
		const stopOutput = () => bridge.stopTerminalOutput();
		process.stdout.on("error", stopOutput);
		const spawnError = new Promise<never>((_r, reject) =>
			child.once("error", reject),
		);
		try {
			await runLifecycle(
				bridge,
				ctrl,
				async () => {
					await Promise.race([
						spawnError,
						new Promise<void>((done) => child.once("spawn", done)),
					]);
					ctrl.signal.throwIfAborted();
					if (!child.pid) throw new Error("ACP agent did not start");
					await piSteering?.own(child.pid);
					const { connection, sessionId } = await bridge.start(
						ndJsonStream(
							Writable.toWeb(child.stdin),
							Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>,
							{
								maxMessageBytes: 8 * 1024 * 1024,
							},
						),
						child.pid,
						ctrl.signal,
						mcpServers,
					);
					if (connection.signal.aborted)
						throw new Error("ACP connection closed during startup");
					console.error(`ACP session ${sessionId}`);
					return {
						connection,
						races: [
							spawnError,
							ended.then(({ code, signal }) => {
								throw new Error(`ACP agent exited (${signal ?? code})`);
							}),
							connection.closed.then(() => {
								throw new Error("ACP connection closed");
							}),
						],
					};
				},
				async () => {
					try {
						await bridge.close();
					} finally {
						const killChild = (sig: NodeJS.Signals) =>
							run.windowsVerbatimArguments && child.pid
								? killTree(child.pid, sig)
								: child.kill(sig);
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
				},
			);
		} catch (error) {
			if (ctrl.signal.aborted) return;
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
		}
	} finally {
		if (!cleanupOwned) {
			qwenScopes?.close();
			kiloEvents?.close();
			piSteering?.close();
			await rm(identityDir, { recursive: true, force: true });
		}
	}
}

function watchStopSignals(stop: () => void): () => void {
	for (const sig of ["SIGTERM", "SIGINT", "SIGHUP"] as const)
		process.once(sig, stop);
	return () => {
		for (const sig of ["SIGTERM", "SIGINT", "SIGHUP"] as const)
			process.removeListener(sig, stop);
	};
}

/** Keep only a bounded partial line even when stdin is a pipe. */
function readPromptLines(line: (text: string) => void): () => void {
	let fragments: Buffer[] = [],
		bytes = 0,
		oversized = false;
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
			const nl = chunk.indexOf(10, start);
			const end = nl === -1 ? chunk.length : nl;
			const len = end - start;
			if (!oversized && bytes + len <= MAX_PROMPT) {
				if (len) fragments.push(Buffer.from(chunk.subarray(start, end)));
				bytes += len;
			} else {
				oversized = true;
				fragments = [];
			}
			if (nl === -1) break;
			finish();
			start = nl + 1;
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
