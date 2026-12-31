import { createHash, randomUUID } from "node:crypto";
import { closeSync } from "node:fs";
import { mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import {
	PROTOCOL_VERSION as ACP_VER,
	type AgentCapabilities,
	ClientApp,
	type ClientConnection,
	type CreateElicitationRequest,
	type CreateElicitationResponse,
	type InitializeResponse,
	type McpServerStdio,
	type RequestPermissionRequest,
	type RequestPermissionResponse,
	type SessionUpdate,
	type Stream,
} from "@agentclientprotocol/sdk";
import { DaemonClient } from "../client.ts";
import { gitInfoAsync } from "../git.ts";
import type { InterruptResult } from "../http/wire.ts";
import { ensureDir, stateDir } from "../paths.ts";
import { parsePush } from "../push-frame.ts";
import { autoTags, envTags } from "../tags.ts";
import { acpImageDirectory } from "../transcripts/acp-images.ts";
import { LiveHistory } from "../transcripts/live-history.ts";
import { pushEvent } from "../transcripts/summary.ts";
import type { TranscriptEvent } from "../transcripts/types.ts";
import { PROTOCOL_VERSION, type Registration } from "../types.ts";
import type { UploadedImage } from "../upload-images.ts";
import { VERSION } from "../version.ts";
import {
	AcpAddressedChildren,
	OPENCODE_CHILD_UPDATES,
} from "./acp-addressed-children.ts";
import { readAcpChildren } from "./acp-child-index.ts";
import type { AcpChildReplay } from "./acp-child-replay.ts";
import { AcpChildren, AcpTurnStop } from "./acp-children.ts";
import { AcpCommandCatalog } from "./acp-commands.ts";
import { acpMessageChunk, nextChunkEnd } from "./acp-content.ts";
import {
	type AcpSelectorCommand,
	AcpSessionControls,
	isAcpSelectorCommand,
} from "./acp-controls.ts";
import { diracWhisperText } from "./acp-dirac-steering.ts";
import { ACP_IDENTITY_ENV, ACP_UNSCOPED_SHELL } from "./acp-identity.ts";
import {
	type AcpBridgeOptions,
	type BridgeHost,
	cancelSig,
	checkArchivePaths,
	claimTranscript,
	discardRootReplay,
	isErrno,
	MAX_PROMPT,
	MAX_TEXT,
	openAcpSession,
	openLoadedTranscript,
	providerHistory,
	type ReplayTurn,
	type RootReplay,
	recordRow,
	runKapSession,
	runStdioSession,
	SETUP_MS,
	SetupBuffer,
} from "./acp-launch.ts";
import { type AcpMediaRef, AcpMediaWriter } from "./acp-media.ts";
import {
	antigravityPermissionArguments,
	antigravityPermissionChild,
	antigravitySecurityWarning,
	codexAcpPlan,
	permissionArguments,
	permissionChoices,
} from "./acp-permission.ts";
import type { PiAcpSteering } from "./acp-pi-steering.ts";
import { AcpPlans, isPlanUpdate } from "./acp-plan.ts";
import { acpPrompt } from "./acp-prompt.ts";
import {
	antigravityElicitationQuestions,
	antigravityQuestion,
	elicitationConfirm,
	elicitationQuestions,
} from "./acp-questions.ts";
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
import { ACP_TOOL_KEY, type AcpToolScopes } from "./acp-tool-scope.ts";
import {
	acpChildrenIndexPath,
	acpTranscriptPath,
	acpUsagePath,
} from "./acp-transcript.ts";
import {
	canSteerTurn,
	canStopTurn,
	isDetached,
	nextTurn,
	queueAction,
	type TurnEvent,
} from "./acp-turn-state.ts";
import { acpTurnUsage, supportsAcpTurnUsage } from "./acp-turn-usage.ts";
import { AcpUsageWriter, loadAcpUsage } from "./acp-usage.ts";
import { applyVibeChild } from "./acp-vibe-children.ts";
import {
	VIBE_CHILD_HISTORY,
	VIBE_CHILD_RESTORE_METHOD,
} from "./acp-vibe-steering.ts";
import { VibeAcpUsage } from "./acp-vibe-usage.ts";
import { antigravitySkillPrompt } from "./antigravity-commands.ts";
import {
	confirmedToolMedia,
	recoverAntigravityToolMedia,
} from "./antigravity-tool-media.ts";
import type {
	InteractionRequest,
	InteractionResult,
} from "./interaction-types.ts";
import type { KiloEvents } from "./kilo-events.ts";
import { kiloLineage } from "./kilo-tool-scope.ts";
import type { KimiKapAgent } from "./kimi-kap-agent.ts";
import type { KimiSendConfirmation } from "./kimi-kap-sender.ts";
import { KiroSteering } from "./kiro-steering.ts";
import { OPENCODE_SESSION_ID } from "./opencode-ident.ts";
import type { QwenToolScopes } from "./qwen-tool-scope.ts";

export type { AcpBridgeOptions } from "./acp-launch.ts";

const PERM_MS = 120_000;
const MAX_QUEUE = 64;
const MAX_RECEIPTS = MAX_QUEUE * 4;
const MAX_PERMS = 16;

type Receipt = {
	method: "ack" | "nack" | "msg.nack" | "acp.pi.steer" | "acp.steer";
	params: unknown;
};
type Turn = ReplayTurn & {
	stop?: AcpTurnStop;
	confirmLaunch?: boolean;
	childSessionId?: string;
	permissionScope?: symbol;
	block?: NonNullable<AcpSteerTurn["block"]> & { attachments?: AcpMediaRef[] };
};

const words = (s: string) => new Set(s.split(" "));
const TOOL_KEY_HARNESSES = words("claude antigravity opencode kilo qwen");
const UNSCOPED_HARNESSES = words("dirac kimi kilo qwen");
const bit = (v: unknown) => (v ? "1" : "0");
const errMsg = (e: unknown) => (e instanceof Error ? e.message : String(e));

type BindCtx = {
	init: InitializeResponse;
	sid: string;
	reqId?: string;
	cwd: string;
	mcp: McpServerStdio[];
	canResume: boolean;
	signal: AbortSignal;
};
interface AcpProviderAdapter {
	init?(
		b: Bridge,
		info: InitializeResponse["agentInfo"],
		caps?: AgentCapabilities,
	): void;
	bind?(
		b: Bridge,
		ctx: BindCtx,
	): Promise<boolean | undefined> | boolean | undefined;
}

const ADAPTERS: Record<string, AcpProviderAdapter> = {
	antigravity: {
		init(b, info) {
			b.antigravityPromptSteering =
				info?.name === "Antigravity ACP Server" &&
				versionAtLeast(info.version, [1, 5, 18]);
			b.detachedActivity = "usage-settled";
		},
	},
	dirac: {
		init(b, info, caps) {
			b.diracSteering =
				info?.name === "dirac" &&
				info.version === "0.6.3" &&
				caps?._meta?.["dev.dirac/whisper"] === true &&
				caps?._meta?.["dev.dirac/steering_status"] === true;
		},
	},
	qwen: {
		init(b, info) {
			b.qwenSteering = info?.name === "qwen-code" && info.version === "0.29.1";
		},
		async bind(b, { init, sid }) {
			if (!b.qwenScopes) return false;
			if (
				init.agentInfo?.name === "qwen-code" &&
				versionAtLeast(init.agentInfo.version, [0, 29, 1])
			) {
				await b.qwenScopes.bind(sid, b.children!);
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
		async bind(b, { init, sid, cwd }) {
			const v = init.agentInfo?.version;
			if (
				init.agentInfo?.name === "goose" &&
				(v === "1.61.0" || v === "1.61.1")
			) {
				const { GooseDelegates } = await import("./goose-delegates.ts");
				const add = b.bindAddressed([], false, true);
				b.gooseDelegates = new GooseDelegates(sid, cwd, (p, id, t) =>
					add.registerResident(p, id, t),
				);
			}
			return false;
		},
	},
	"mistral-vibe": {
		init(b, info) {
			if (info?.name === "@mistralai/mistral-vibe")
				b.detachedActivity = "quiet";
		},
		async bind(b, { init, sid, reqId, signal }) {
			b.providerTurnUsage &&= init.agentInfo?.version === "3.1.5";
			if (b.providerTurnUsage) b.vibeUsage = new VibeAcpUsage();
			if (b.providerTurnUsage && init._meta?.[VIBE_CHILD_HISTORY] === true) {
				const { AcpChildReplay } = await import("./acp-child-replay.ts");
				b.vibeChildren = new AcpChildReplay(
					join(dirname(b.identityPath), "vibe-child-history.db"),
				);
				if (reqId) await b.vibeChildren.index("mistral-vibe", sid, signal);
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

export class Bridge implements AcpSteerHost, BridgeHost {
	readonly daemon = new DaemonClient();
	private readonly controls = new AcpSessionControls();
	private readonly commands: AcpCommandCatalog;
	private readonly plans = new AcpPlans();
	private readonly compactions = new AcpCompactions();
	private readonly tools = new AcpToolResults(MAX_TEXT);
	private readonly setup = new SetupBuffer();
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
	private liveHistory?: LiveHistory;
	private transcript?: number;
	turn?: Turn;
	children?: AcpChildren;
	private media?: AcpMediaWriter;
	private readonly pendingToolMedia = new Map<string, TranscriptEvent>();
	private nativeMediaFlush?: Promise<void>;
	private readonly childInteractions = new Map<string, Turn>();
	detachedActivity?: "usage-settled" | "quiet";
	private detachedTimeout?: ReturnType<typeof setTimeout>;
	private draining?: Promise<void>;
	private steering?: Promise<void>;
	kiroSteering?: KiroSteering;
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
				if (this.turn && isDetached(this.turn.phase))
					this.settleDetached(this.turn);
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
		const idFn = (v: unknown) => v;
		this.app = new ClientApp()
			.onNotification("opencode/session/child_update", idFn, ({ params }) => {
				if (options.harness === "opencode" && this.ready && !this.stopping)
					this.addressedChildren?.observe(params);
			})
			.onRequest("session/request_permission", ({ params, signal }) =>
				this.permission(params, signal),
			)
			.onRequest("elicitation/create", ({ params, signal }) =>
				this.elicitation(params, signal),
			)
			.onNotification("session/update", ({ params: { sessionId, update } }) =>
				this.onSessionUpdate(sessionId, normalizeAcpToolMedia(update)),
			);
		this.registerHandlers(options.harness, idFn);
		this.bindDaemon();
	}

	bindAddressed(
		servers: McpServerStdio[],
		hostOwned: boolean,
		resident: boolean,
	) {
		const added = new AcpAddressedChildren(
			this.sessionId!,
			this.children!,
			this.connection!,
			this.options.cwd,
			servers,
			hostOwned,
			resident,
		);
		this.addressedChildren = added;
		return added;
	}

	private registerHandlers(harness: string, idFn: (v: unknown) => unknown) {
		if (harness === "dirac") {
			this.app.onNotification(
				"dev.dirac/steering_status",
				idFn,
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
			this.app.onRequest("craft/drainMidTurnQueue", idFn, ({ params }) => {
				const a = this.qwenInput;
				const t = this.turn;
				if (
					!a ||
					a.turn !== t ||
					!canSteerTurn(t.phase, t.cancelled) ||
					this.stopping
				)
					return { items: [] };
				const reply = a.item.drain(params);
				if (reply.items.length) {
					this.recordTurnPrompt(t);
					this.flushBlock(t);
					this.recordPrompt(a.prompt);
				}
				return reply;
			});
		}
	}

	private bindDaemon() {
		const d = this.daemon;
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
		d.on("acp.protect", () => this.connection?.close());
		d.on("control", (raw) => {
			const { requestId, ...req } = raw as {
				requestId: string;
				kind?: string;
				line?: string;
				mode?: string;
			};
			replyAsync("control_result", requestId, this.control(req), "failed");
		});
		d.on("interrupt", (raw) => {
			const { requestId, childSessionId } = raw as {
				requestId: string;
				childSessionId?: string;
			};
			const work = this.cancel(childSessionId).then((result) => ({
				result,
				...(result === "pending" && {
					detail:
						"The provider has not confirmed that the turn was interrupted.",
				}),
			}));
			replyAsync("interrupt_result", requestId, work, "unsupported");
		});
		d.on("push", (raw) => {
			const { message, text, images } = raw as {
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
		d.on("wake", (raw) => {
			const r = raw as {
				requestId: string;
				sessionId: string;
				messageId: string;
				text: string;
				images?: UploadedImage[];
				urgent?: boolean;
			};
			const reply = (ok: boolean, uncertain = false, busy = false) =>
				this.notify("wake_result", {
					requestId: r.requestId,
					ok,
					uncertain,
					busy,
				});
			if (
				!this.ready ||
				this.stopping ||
				typeof r.sessionId !== "string" ||
				typeof r.text !== "string"
			)
				return reply(false);
			const started = () =>
				this.notify("wake_result", { requestId: r.requestId, started: true });
			if (this.kap && this.children?.announced(r.sessionId)) {
				let began = false;
				let confirmed = false;
				void acpPrompt(r.text, r.images)
					.then(async (content) => {
						began = true;
						started();
						const out = await this.kap!.child(
							r.sessionId,
							content,
							r.urgent === true,
							() => {
								confirmed = true;
								reply(true);
							},
						);
						if (out === "busy") return reply(false, false, true);
						this.children?.finishPrompt(
							r.sessionId,
							out === "cancelled" ? "cancelled" : "end_turn",
						);
						if (!confirmed) reply(false, true);
					})
					.catch(() => !confirmed && reply(false, began));
			} else if (this.addressedChildren) {
				void this.addressedChildren.prompt(
					r.sessionId,
					r.messageId,
					r.text,
					r.images,
					reply,
					started,
					{
						urgent: r.urgent === true,
					},
				);
			} else reply(false);
		});
		d.onClose(() => {
			this.usageReady = false;
			this.reconnectLater();
		});
	}

	private onSessionUpdate(sid: string, update: SessionUpdate) {
		if (this.stopping) return;
		if (!this.ready) {
			if (
				this.startupConfig &&
				sid === this.sessionId &&
				update.sessionUpdate === "config_option_update"
			)
				this.controls.update(update);
			else
				this.setup.buffer(
					sid,
					update,
					this.options.sessionId,
					this.readingRootReplay,
					this.rootReplay,
					(t, _raw, u, att, toolMedia) =>
						this.update(t as Turn, u, att, toolMedia),
					(s, u, t) => this.recordCompaction(s, u, t as Turn),
					(t) => this.flushBlock(t as Turn),
				);
			return;
		}
		if (sid === this.sessionId || this.children?.announced(sid)) {
			this.toolScopes?.observe(sid, update);
			void this.gooseDelegates?.observe(sid, update);
		}
		if (
			this.addressedChildren?.directUpdate(sid, update) ||
			this.childUpdate(sid, update)
		)
			return;
		if (sid === this.sessionId) this.sessionUpdate(update);
	}

	private flushBlock(turn: Turn) {
		this.writeBlock(turn);
		turn.block = undefined;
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
				protocolVersion: ACP_VER,
				clientCapabilities: {
					session: { compaction: {}, notices: {} },
					plan: {},
					elicitation: { form: {}, url: {} },
					subagents: {},
					...(harness === "opencode" && {
						_meta: { [OPENCODE_CHILD_UPDATES]: true },
					}),
				},
				clientInfo: { name: "pulsar", version: VERSION },
			},
			startup,
		);
		if (init.protocolVersion !== ACP_VER)
			throw new Error(
				`Unsupported ACP protocol version ${init.protocolVersion}`,
			);
		this.capabilities = init.agentCapabilities;
		if (providerHistory(this.capabilities))
			this.liveHistory = new LiveHistory();
		ADAPTERS[harness]?.init?.(this, init.agentInfo, this.capabilities);
		this.steeringProtocol = this.kap ? "host-owned" : acpSteeringProtocol(init);

		const kiro = init.agentCapabilities?._meta?.kiro as
			| {
					extensionMethods?: unknown;
					replayMarking?: unknown;
					sessionList?: unknown;
			  }
			| undefined;
		if (
			harness === "kiro" &&
			kiro &&
			Array.isArray(kiro.extensionMethods) &&
			(kiro.extensionMethods.includes("_session/steer") ||
				(kiro.sessionList === true && kiro.replayMarking === true))
		) {
			this.steeringProtocol = "kiro";
			this.kiroSteering = new KiroSteering();
		}
		const opened = await openAcpSession(
			conn,
			harness,
			reqId,
			this.capabilities,
			{ cwd, mcpServers: mcp },
			startup,
			init.agentInfo,
			(r) => {
				this.rootReplay = r;
				this.readingRootReplay = !!r;
			},
		);
		const { sessionId: sid, state, canResume, canLoad } = opened;
		const path = acpTranscriptPath(harness, sid);
		const clearId = () => {
			this.sessionId = undefined;
		};
		if (!reqId && settings) {
			const archive = [
				path,
				acpUsagePath(path),
				acpChildrenIndexPath(path),
				acpImageDirectory(path),
			];
			await checkArchivePaths(harness, archive, sid, clearId);
		}
		this.sessionId = sid;
		if (init.agentInfo?.name === "pi-acp") this.piSteering?.bind(sid);

		this.controls.install(state);
		if (settings) {
			this.setup.consumeStartupConfig(sid, (u) => this.controls.update(u));
			this.startupConfig = true;
			for (const kind of ["model", "effort"] as const) {
				const target = settings[kind];
				if (target === undefined) continue;
				startup.cancellationSignal.throwIfAborted();
				const res = await this.controls.select(conn.agent, sid, target, kind);
				if (res.result !== "ok")
					throw new Error(
						`Could not confirm launch ${kind}: ${res.detail ?? "provider refused the setting"}`,
					);
			}
			this.checkLaunchSettings();
		}
		const git = await gitInfoAsync(cwd, { lane: "user" });
		this.checkLaunchSettings();
		await ensureDir(dirname(path));
		stopSignal.throwIfAborted();
		if (!reqId && !this.liveHistory)
			this.transcript = await claimTranscript(
				harness,
				path,
				sid,
				stopSignal,
				() => this.checkLaunchSettings(),
				clearId,
			);
		this.media = new AcpMediaWriter(path);
		this.children = new AcpChildren(
			harness,
			sid,
			() => {
				if (!this.ready || this.stopping) return;
				this.refreshCapabilities();
				this.notify("acp.children", {});
			},
			reqId ? await readAcpChildren(harness, sid) : undefined,
			this.media,
		);
		const agentName = init.agentInfo?.name ?? "";
		this.providerTurnUsage = supportsAcpTurnUsage(harness, agentName);
		const bound = await ADAPTERS[harness]?.bind?.(this, {
			init,
			sid,
			reqId,
			cwd,
			mcp,
			canResume,
			signal: stopSignal,
		});
		const prevUsage = reqId
			? await loadAcpUsage({ harness, sessionId: sid })
			: null;
		this.usageObserved = !!(prevUsage?.context || prevUsage?.cost);
		this.usageWriter = new AcpUsageWriter({ harness, sessionId: sid }, () => {
			if (this.usageObserved || this.stopping) return;
			this.usageObserved = true;
			this.refreshCapabilities();
		});
		if (reqId) this.checkLaunchSettings();
		const hasToolScope =
			!!this.toolScopes &&
			(bound === true ||
				agentName === "@agentclientprotocol/claude-agent-acp" ||
				this.antigravityPromptSteering);
		this.registration = {
			harness,
			sessionId: sid,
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
				acpResume: bit(canResume || canLoad),
				acpProtect: bit(canLoad),
				...(this.liveHistory && { acpHistory: "provider" }),
				...(hasToolScope && { acpToolScope: "1" }),
				acpQuestions: "1",
				acpImage: bit(this.capabilities?.promptCapabilities?.image),
				...this.runtimeMeta(),
			},
		};
		stopSignal.throwIfAborted();
		await this.connectDaemon();
		delete this.registration.name;
		stopSignal.throwIfAborted();
		if (reqId) {
			if (this.rootReplay) this.writeBlock(this.rootReplay);
			if (!this.liveHistory)
				this.transcript = await openLoadedTranscript(
					this.options,
					path,
					stopSignal,
					this.rootReplay?.replay,
				);
			await this.dropReplay();
		}
		const tmp = `${this.identityPath}.tmp`;
		await writeFile(tmp, JSON.stringify(this.registration), { mode: 0o600 });
		await rename(tmp, this.identityPath);
		this.ready = true;
		await this.kiloEvents?.bind(sid, this.children, !!reqId);
		this.children.persist();
		this.applySetupUpdates(sid);
		if (reqId && this.vibeChildren) {
			void conn.agent
				.request(
					VIBE_CHILD_RESTORE_METHOD,
					{ sessionId: sid },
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
		return { sessionId: sid, connection: conn };
	}

	private async dropReplay() {
		const r = this.rootReplay?.replay;
		this.rootReplay = undefined;
		this.readingRootReplay = false;
		await discardRootReplay(r);
	}

	private async connectDaemon() {
		const d = this.daemon;
		await d.connect(true);
		if (this.stopping) return d.close();
		try {
			await d.call("hello", {
				protocol: PROTOCOL_VERSION,
				version: VERSION,
				registration: this.registration,
			});
			this.ownsSession = true;
			for (const event of this.liveHistory?.values() ?? [])
				await d.call("acp.history", { event });
			await d.call("set_status", {
				status: this.turn || this.steering ? "busy" : "idle",
			});
			await this.sendingUsage;
			this.usageReady = true;
			this.flushTurnUsage();
			await Promise.all(
				[...this.receipts.keys()].map((id) => this.flushReceipt(id)),
			);
		} catch (e) {
			d.close();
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

	private setStatus(busy: boolean) {
		this.notify("set_status", { status: busy ? "busy" : "idle" });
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
		const r = this.receipts.get(id);
		if (
			!r ||
			!this.daemon.connected ||
			this.flushingReceipts.has(id) ||
			this.flushingReceipts.size >= MAX_RECEIPTS
		)
			return;
		this.flushingReceipts.add(id);
		try {
			await this.daemon.call(r.method, r.params, 4000);
			if (this.receipts.get(id) === r) this.receipts.delete(id);
		} catch {
		} finally {
			this.flushingReceipts.delete(id);
			if (this.receipts.get(id) !== r) {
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

	/** The only writer of the turn and its phase. */
	private stepTurn(turn: Turn, event: TurnEvent): boolean {
		if (this.turn && this.turn !== turn) return false;
		const next = nextTurn(this.turn?.phase ?? "idle", event);
		if (!next) return false;
		if (next === "idle") this.turn = undefined;
		else {
			turn.phase = next;
			this.turn = turn;
		}
		return true;
	}

	private queueAction() {
		return queueAction({
			ready: this.ready,
			stopping: this.stopping,
			switchingConfig: this.switchingConfig,
			steering: !!this.steering,
			phase: this.turn?.phase ?? "idle",
			cancelled: !!this.turn?.cancelled,
		});
	}

	drainQueue() {
		if (!this.queue.length) return;
		const action = this.queueAction();
		if (action === "steer") this.steerQueue(this.turn!);
		else if (action === "start")
			this.draining ??= this.drain().finally(() => {
				this.draining = undefined;
				this.drainQueue();
			});
	}

	private steerQueue(turn: Turn) {
		const canSteer =
			this.steeringProtocol ||
			this.antigravityPromptSteering ||
			this.piSteering?.canSubmit ||
			(this.diracSteering && !this.diracInput) ||
			this.qwenSteering;
		if (canSteer && (this.steeringProtocol !== "goose" || turn.gooseRunId)) {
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
				this.steering = routes
					.find(([ok]) => ok)![1]()
					.finally(() => {
						this.steering = undefined;
						if (!this.turn && !this.queue.length) this.setStatus(false);
						this.drainQueue();
					});
			}
		}
	}

	private async drain() {
		const { connection: conn, sessionId: sid } = this;
		if (!conn || !sid) return;
		// While a turn settles, late output or a settings switch can start.
		// Both call drainQueue() when they end.
		while (this.queueAction() === "start") {
			const prompt = this.queue.shift();
			if (!prompt) return;
			const confirmLaunch = this.firstPrompt && !!this.options.settings;
			if (confirmLaunch) {
				try {
					this.checkLaunchSettings();
				} catch (err) {
					const detail = errMsg(err);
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
			this.stepTurn(turn, "start");
			this.setStatus(true);
			try {
				const content = await this.preparePrompt(prompt);
				this.flushBlock(turn);
				if (!prompt.messageId) this.recordTurnPrompt(turn);
				this.vibeUsage?.begin();
				this.stepTurn(turn, "sent");
				const response = conn.agent.request("session/prompt", {
					sessionId: sid,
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
				const sent = turn.phase === "running";
				if (sent) this.vibeUsage?.finish(null);
				this.writeBlock(turn);
				const detail = String(err).slice(0, MAX_TEXT);
				console.error(detail);
				this.record({ role: "system", kind: "system", text: detail });
				if (
					prompt.messageId &&
					sent &&
					!turn.delivered &&
					!refusedPrompt(err, sid)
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
		this.stepTurn(turn, "answered");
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
			// The steered prompt still runs. A new Stop must reach it.
			turn.stop = new AcpTurnStop();
			this.stepTurn(turn, "steer-started");
			await this.steering;
			this.stepTurn(turn, "steer-ended");
			turn.stop.ended();
			this.writeBlock(turn);
		}
		for (const c of turn.permissions.values()) c();
		if (prompt.messageId) this.received.delete(prompt.messageId);
		this.stepTurn(turn, "finished");
		if (turn.printed) this.print("\n");
		if ((!this.queue.length && !this.steering) || this.stopping)
			this.setStatus(false);
		await this.flushNativeToolMedia();
	}

	async confirmKimiSend(request: KimiSendConfirmation) {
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
		const conn = this.connection;
		if (!conn) return "not-running";
		if (childId !== undefined) {
			if (this.qwenScopes)
				return this.qwenScopes.stop(childId, (m, p) =>
					conn.agent.request(m, p, cancelSig(3000)),
				);
			if (this.kap && this.children?.announced(childId))
				return this.kap.stopChild(childId);
			return (
				this.children?.cancel(childId, async () => {
					const sent = conn.agent.notify("session/cancel", {
						sessionId: childId,
					});
					this.cancelChildInteractions(childId);
					await sent;
				}) ?? "not-running"
			);
		}
		const { turn, sessionId: sid } = this;
		if (!turn || !sid || !canStopTurn(turn.phase)) return "not-running";
		turn.stop ??= new AcpTurnStop();
		return turn.stop.send(async () => {
			turn.cancelled = true;
			const sent = conn.agent.notify("session/cancel", { sessionId: sid });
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
		const allowAlways = opt("allow_always");
		const allow = opt("allow_once");
		const deny = opt("reject_once");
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
			return chosen && !signal.aborted && !turn.cancelled
				? select(chosen)
				: cancelled;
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
		const args =
			harness === "antigravity"
				? antigravityPermissionArguments(req.toolCall, pending?.input)
				: (permissionArguments(req.toolCall) ?? pending?.input);
		const allowAlwaysWarning =
			harness === "antigravity" && allowAlways
				? antigravitySecurityWarning(allowAlways)
				: undefined;
		const protocolKind = req.toolCall.kind ?? pending?.kind;
		const tool =
			req.toolCall.title ?? pending?.title ?? protocolKind ?? "ACP tool";
		const input = {
			...(args != null && { arguments: args }),
			...(protocolKind && { protocolKind }),
			acpPermissionOptions: req.options.map((option) => {
				const warning =
					harness === "antigravity"
						? antigravitySecurityWarning(option)
						: undefined;
				return {
					optionId: option.optionId,
					name: option.name,
					kind: option.kind,
					...(warning ? { warning } : {}),
				};
			}),
		};
		// Only the unambiguous one-time pair can use the standard approval buttons.
		// Preserve extra choices. YOLO can still use a unique one-time grant.
		if (
			!allow ||
			!deny ||
			args == null ||
			req.options.length !== (allowAlways ? 3 : 2)
		) {
			const choices = permissionChoices(req.options, args == null);
			if (!choices) return cancelled;
			const res = await this.interaction(turn, signal, {
				kind: "select",
				tool,
				input,
				prompt: choices.prompt,
			});
			if (signal.aborted || turn.cancelled) return cancelled;
			if (
				res?.decision === "allow-once" &&
				allow &&
				args != null &&
				req.options.filter((o) => o.kind === "allow_once").length === 1
			)
				return select(allow.optionId);
			if (res?.decision === "deny" && deny) return select(deny.optionId);
			const id =
				res?.answer?.kind === "select"
					? choices.ids.get(res.answer.value)
					: undefined;
			return id ? select(id) : cancelled;
		}
		const res = await this.interaction(turn, signal, {
			kind: "permission",
			tool,
			sessionRules: allowAlways ? [allowAlways.name] : null,
			input: {
				...input,
				option: allow.name,
				...(allowAlwaysWarning
					? { sessionRuleWarning: allowAlwaysWarning }
					: {}),
			},
		});
		if (signal.aborted || turn.cancelled) return cancelled;
		if (res?.decision === "allow-session" && allowAlways)
			return select(allowAlways.optionId);
		if (res?.decision === "allow-once") return select(allow.optionId);
		if (res?.decision === "deny") return select(deny.optionId);
		return cancelled;
	}

	private async elicitation(
		req: CreateElicitationRequest,
		signal: AbortSignal,
	): Promise<CreateElicitationResponse> {
		if (!("sessionId" in req)) return { action: "cancel" };
		const turn = this.turnForInteraction(req.sessionId);
		if (!turn) return { action: "cancel" };
		const message = elicitationConfirm(req);
		if (message) {
			this.confirmDelivery(turn);
			const res = await this.interaction(turn, signal, {
				kind: "confirm",
				tool: "ACP confirmation",
				input:
					req.mode === "url"
						? { mode: req.mode, url: req.url }
						: { mode: req.mode },
				prompt: { kind: "confirm", title: this.options.harness, message },
			});
			if (signal.aborted || turn.cancelled || res?.answer?.kind !== "confirm")
				return { action: "cancel" };
			if (!res.answer.confirmed) return { action: "decline" };
			return req.mode === "url"
				? { action: "accept" }
				: { action: "accept", content: {} };
		}
		const form =
			(this.options.harness === "antigravity"
				? antigravityElicitationQuestions(req)
				: null) ?? elicitationQuestions(req);
		if (!form) return { action: "cancel" };
		this.confirmDelivery(turn);
		const ans = await this.interaction(turn, signal, {
			kind: "question",
			tool: "ACP question",
			prompt: form.prompt,
		});
		if (signal.aborted || turn.cancelled) return { action: "cancel" };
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
			} else if (turn.phase === "detached-ended" && !turn.permissions.size)
				setImmediate(
					() =>
						turn.phase === "detached-ended" &&
						!turn.permissions.size &&
						this.finishDetached(turn),
				);
		}
	}

	private applySetupUpdates(sid: string) {
		for (const p of this.setup.updates.splice(0)) {
			if (this.childUpdate(p.sessionId, p.update) || p.sessionId !== sid)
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
		for (const id of this.setup.partialSetup)
			this.children?.markReplayPartial(id);
		this.setup.partialSetup.clear();
	}

	private childUpdate(sid: string, update: SessionUpdate): boolean {
		try {
			if (
				this.sessionId &&
				this.children &&
				this.vibeChildren &&
				applyVibeChild(
					this.sessionId,
					sid,
					update,
					this.children,
					this.vibeChildren,
				)
			)
				return true;
			if (update.sessionUpdate === "notice") {
				const root = sid === this.sessionId;
				if (root || this.children?.announced(sid)) {
					const title = conversationTitle(update.title);
					if (title)
						this.notify("acp.notice", {
							title,
							description: conversationTitle(update.description),
							severity: update.severity,
							...(!root && { childSessionId: sid }),
						});
				}
				return true;
			}
			if (
				update.sessionUpdate === "subagent_update" &&
				update.state?.state === "idle" &&
				this.children?.ownedBy(update.sessionId, sid)
			)
				this.cancelChildInteractions(update.sessionId);
			const used =
				this.children?.update(sid, update, (ev) => this.record(ev)) ?? false;
			if (
				this.kap &&
				update.sessionUpdate === "subagent_update" &&
				this.children?.ownedBy(update.sessionId, sid)
			)
				this.children.setPromptable(update.sessionId, true);
			return used;
		} catch (e) {
			console.error("ACP child update could not be recorded", e);
			return (
				sid !== this.sessionId || update.sessionUpdate === "subagent_update"
			);
		}
	}

	private runtimeMeta() {
		const commands = this.commands.list(this.controls.catalog());
		const entries = [...commands.values()];
		const digest = createHash("sha256")
			.update(
				JSON.stringify([
					entries.map(({ entry }) => entry),
					this.controls.selection?.current,
					this.controls.current("collaboration"),
					this.controls.permissionPolicy,
					this.controls.modeChoices(),
				]),
			)
			.digest("hex")
			.slice(0, 16);
		const steer =
			this.steeringProtocol ||
			this.antigravityPromptSteering ||
			this.qwenSteering ||
			this.diracSteering ||
			this.piSteering?.ready;
		return {
			...(this.conversationTitle !== undefined && {
				acpTitle: this.conversationTitle,
			}),
			acpControlsRevision: digest,
			acpEffort: this.controls.current("effort") ?? "",
			acpModes: bit(this.controls.selection?.modes.length),
			acpCommands: bit(commands.size),
			acpSubagents: bit(
				this.children?.observed || this.options.harness === "kimi",
			),
			acpSkills: bit(entries.some(({ entry }) => entry.skill)),
			acpUsage: bit(this.usageObserved),
			acpSteer: bit(steer),
		};
	}

	refreshCapabilities() {
		const reg = this.registration;
		if (!reg || this.stopping) return;
		const next = this.runtimeMeta();
		if (
			reg.model === this.controls.model &&
			Object.entries(next).every(([k, v]) => reg.meta?.[k] === v)
		)
			return;
		reg.model = this.controls.model;
		reg.meta = { ...reg.meta, ...next };
		this.notify("hello", {
			protocol: PROTOCOL_VERSION,
			version: VERSION,
			registration: reg,
		});
	}

	private sessionUpdate(update: SessionUpdate) {
		const t = update.sessionUpdate;
		if (t === "user_message_chunk")
			this.vibeUsage?.userMessage(update.messageId);
		if (t === "session_info_update") {
			this.kiroSteering?.update(update._meta?.kiro);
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
			const ev = this.plans.apply(this.sessionId, update);
			if (!ev) return;
			if (this.turn) {
				this.confirmDelivery(this.turn);
				this.flushBlock(this.turn);
			}
			this.record(ev);
		} else if (isCompactionUpdate(update) && this.sessionId) {
			this.recordCompaction(this.sessionId, update, this.turn);
		} else if (this.controls.update(update)) {
			this.refreshCapabilities();
		} else if (t === "usage_update") {
			this.usageWriter?.add(update);
			this.vibeUsage?.observe(update._meta);
			if (this.turn && isDetached(this.turn.phase)) {
				if (this.detachedActivity === "usage-settled")
					this.settleDetached(this.turn);
				else this.refreshDetached(this.turn);
			}
		} else if (this.turn) {
			if (isDetached(this.turn.phase)) this.refreshDetached(this.turn);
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
		sid: string,
		update: Extract<
			SessionUpdate,
			{ sessionUpdate: "compaction_update" | "compaction_summary_chunk" }
		>,
		turn?: Turn,
	) {
		const ev = this.compactions.apply(sid, update);
		if (!ev) return;
		if (turn) this.flushBlock(turn);
		this.record(ev, turn?.replay);
	}

	private turnForInteraction(
		sid: unknown,
		providerChild = false,
	): Turn | undefined {
		if (!this.ready || this.stopping) return;
		if (
			typeof sid === "string" &&
			(providerChild || this.children?.announced(sid))
		) {
			const turn =
				this.childInteractions.get(sid) ??
				(this.childInteractions.size < MAX_PERMS
					? {
							childSessionId: sid,
							cancelled: false,
							delivered: true,
							printed: false,
							permissions: new Map(),
						}
					: undefined);
			return turn?.cancelled ? undefined : turn;
		}
		if (sid !== this.sessionId || this.turn?.cancelled) return;
		return (
			this.turn ?? (this.detachedActivity ? this.detachedTurn() : undefined)
		);
	}

	private cancelChildInteractions(sid: string) {
		const turn = this.childInteractions.get(sid);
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
		this.stepTurn(turn, "output");
		this.setStatus(true);
		this.refreshDetached(turn);
		return turn;
	}

	private refreshDetached(turn: Turn) {
		this.stepTurn(turn, "output");
		clearTimeout(this.detachedTimeout);
		this.detachedTimeout = setTimeout(() => this.settleDetached(turn), 30_000);
		this.detachedTimeout.unref();
	}

	private settleDetached(turn: Turn) {
		if (!this.stepTurn(turn, "quiet")) return;
		if (!turn.permissions.size) this.finishDetached(turn);
	}

	private finishDetached(turn: Turn) {
		if (turn !== this.turn) return;
		turn.stop?.ended();
		clearTimeout(this.detachedTimeout);
		this.writeBlock(turn);
		if (turn.printed) this.print("\n");
		this.stepTurn(turn, "finished");
		void this.flushNativeToolMedia();
		this.setStatus(false);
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
		const fail = { result: "unsupported" } as const;
		const { harness } = this.options;
		if (harness === "qwen") {
			const sid = await this.qwenScopes?.consume(
				req.callId,
				req.proof,
				req.tool,
			);
			return sid ? { result: "ok", sessionId: sid } : fail;
		}
		if (harness === "kilo") {
			const path = req.lineage;
			if (!kiloLineage(path) || path[0] !== this.sessionId || !this.children)
				return fail;
			if (
				this.toolScopes?.consumeHostClaim(
					JSON.stringify(path),
					req.callId,
					req.proof,
					req.tool,
					OPENCODE_SESSION_ID,
				) !== path.at(-1)
			)
				return fail;
			for (let i = 1; i < path.length; i++) {
				const p = path[i - 1]!;
				const id = path[i]!;
				if (!this.children.announced(id))
					this.children.update(
						p,
						{
							sessionUpdate: "subagent_update",
							sessionId: id,
							title: "Kilo task",
						},
						() => {},
					);
				if (!this.children.ownedBy(id, p)) return fail;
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
				if (!sid || !this.children?.announced(sid)) return fail;
				await this.children.flush();
			}
			return sid ? { result: "ok", sessionId: sid } : fail;
		}
		const sid = this.toolScopes?.consume(req.callId, req.proof, req.tool);
		if (sid === this.sessionId) return { result: "ok", sessionId: sid };
		if (sid && this.children?.announced(sid)) {
			await this.children.flush();
			return { result: "ok", sessionId: sid };
		}
		return fail;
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
		const fail = (detail: string) => ({
			result: "unsupported" as const,
			detail,
		});
		if (!this.ready && !this.stopping) {
			if (req.kind === "mode.get" || req.kind === "commands")
				await this.startupFinished;
			else return { result: "busy", detail: "The ACP session is starting." };
		}
		if (!this.ready || !this.connection || !this.sessionId || this.stopping)
			return fail("The ACP session is unavailable.");
		if (req.childSessionId !== undefined) {
			if (
				typeof req.childSessionId !== "string" ||
				!this.children?.announced(req.childSessionId) ||
				(req.kind !== "commands" &&
					!(req.kind === "command" && typeof req.line === "string"))
			)
				return { result: "unsupported" };
			const arg = req.kind === "commands" ? undefined : req.line;
			return (
				(this.kap
					? this.kap.childCommand(req.childSessionId, arg)
					: this.addressedChildren?.command(req.childSessionId, arg)) ?? {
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
			if (this.stopping) return fail("The ACP session is unavailable.");
			this.refreshCapabilities();
		}
		const modes = this.controls.selection;
		const busy =
			!!this.turn ||
			!!this.steering ||
			this.switchingConfig ||
			this.queue.length > 0;
		const busyMsg = "Wait for the current ACP operation to finish.";
		const busyDetail = busy ? { detail: busyMsg } : {};
		const busyRes = { result: "busy" as const, detail: busyMsg };
		if (req.kind === "mode.get")
			return {
				result: "ok",
				mode: modes?.current ?? null,
				permissionPolicy: this.controls.permissionPolicy,
				permissionChoices: !busy ? this.controls.permission?.modes : undefined,
				collaborationMode: this.controls.current("collaboration"),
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
		if (req.kind === "permission.set" && typeof req.mode === "string")
			return busy ? busyRes : this.selectConfig(req.mode, "permission");
		if (req.kind === "mode.set" && typeof req.mode === "string")
			return busy ? busyRes : this.selectConfig(req.mode, "mode");
		if (line === null) return fail("Unknown ACP control request.");
		if (!name || line.length > 4000 || /\p{Cc}/u.test(line))
			return fail("Invalid ACP command.");
		const args = line.slice(name.length + 1).trim();
		if (isAcpSelectorCommand(name)) {
			const choices = this.controls.commandChoices(name);
			// A provider can withdraw its selector after the picker opens.
			if (name === "model" && args && !choices.length)
				return fail("This session no longer offers model selection.");
			const native = this.controls.commands.find((e) => e.name === name);
			if (choices.length) {
				if (args && this.controls.hasChoice(name, args))
					return busy ? busyRes : this.selectConfig(args, name);
				if (!native || (args && !(name === "effort" && native.args)))
					return fail(this.controls.commandHelp(name));
			}
		}
		const cmd = this.commands.list(this.controls.catalog()).get(name);
		if (!cmd)
			return fail("The session does not have this ACP command or skill.");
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
		kind: "mode" | "permission" | AcpSelectorCommand,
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
		// Output that comes before the prompt is sent belongs to an earlier turn.
		if (turn.delivered || turn.phase === "preparing") return;
		turn.delivered = true;
		if (turn.prompt?.messageId) {
			this.recordTurnPrompt(turn);
			if (turn.confirmLaunch) this.receipt(turn.prompt.messageId, true);
		}
	}

	recordSteeredPrompt(owner: AcpSteerTurn, prompt: AcpSteerPrompt) {
		if (this.turn === owner && owner.phase === "running") {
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
				turn.block ??= {
					id: randomUUID(),
					kind,
					messageId: update.messageId,
					text: "",
					lastWrite: 0,
					written: 0,
				};
				const block = turn.block;
				if (att && offset === 0) {
					block.attachments ??= [];
					block.attachments.push(att);
				}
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
		const media = this.media ? acpToolMedia(update, this.media) : undefined;
		for (const ev of this.tools.apply(
			update,
			this.options.harness,
			false,
			scope,
			media,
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
		const sid = this.sessionId;
		const writer = this.media;
		if (!sid || !writer || !this.pendingToolMedia.size) return;
		this.nativeMediaFlush = (async () => {
			while (this.pendingToolMedia.size) {
				const rows = new Map(this.pendingToolMedia);
				const refs = await recoverAntigravityToolMedia(
					sid,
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
		const b = (turn as Turn).block;
		if (!b || b.written === b.text.length) return;
		this.record(
			{
				role: b.kind === "user" ? "user" : "assistant",
				kind: b.kind === "user" ? "text" : b.kind,
				text: b.text,
				id: b.id,
				...(b.attachments?.length && { acpImages: b.attachments }),
			},
			(turn as Turn).replay,
		);
		b.written = b.text.length;
		b.lastWrite = Date.now();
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
		if (this.liveHistory) {
			const row = { ts: Date.now(), id: randomUUID(), ...event };
			this.liveHistory.append(row);
			if (this.ownsSession) this.notify("acp.history", { event: row });
			return;
		}
		recordRow(
			this.options,
			this.sessionId,
			event,
			replay,
			notice,
			this.transcript,
		);
	}

	async close() {
		this.kiroSteering?.close();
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
			if (isDetached(this.turn.phase)) this.writeBlock(this.turn);
		}
		const conn = this.connection;
		if (
			conn &&
			!conn.signal.aborted &&
			this.sessionId &&
			(!this.options.sessionId || this.ownsSession)
		) {
			if (this.capabilities?.sessionCapabilities?.close != null)
				await conn.agent
					.request(
						"session/close",
						{ sessionId: this.sessionId },
						cancelSig(1000),
					)
					.catch(() => {});
			else if (this.turn) void this.cancel().catch(() => {});
		}
		conn?.close();
		await this.draining;
		await this.children?.flush();
		await this.steering;
		await this.usageWriter?.finish();
		await this.sendingUsage;
		await this.flushNativeToolMedia();
		this.daemon.close();
		if (this.transcript !== undefined) closeSync(this.transcript);
		await this.dropReplay();
	}
}

export async function runAcpBridge(options: AcpBridgeOptions): Promise<void> {
	const [binary, ...args] = options.command;
	if (!binary) throw new Error("An ACP command is required");
	const cwd = resolve(options.cwd);
	const baseEnv: NodeJS.ProcessEnv = { ...process.env, ...options.env };
	const useKap =
		options.harness === "kimi" &&
		(await import("./kimi-kap-owner.ts").then((o) =>
			options.sessionId
				? o.isKimiKapOwner(options.sessionId)
				: o.newKimiKapOwner(options.command, cwd, {
						...baseEnv,
						[ACP_IDENTITY_ENV]: ACP_UNSCOPED_SHELL,
					}),
		));
	const idDir = await mkdtemp(join(tmpdir(), "pulsar-acp-"));
	const identityPath = join(idDir, "session.json");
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
		...baseEnv,
		[ACP_IDENTITY_ENV]: UNSCOPED_HARNESSES.has(options.harness)
			? ACP_UNSCOPED_SHELL
			: identityPath,
	};
	const opts = { ...options, cwd };
	if (useKap) {
		const done = await runKapSession(
			opts,
			binary,
			cwd,
			env,
			idDir,
			(kap) => new Bridge(opts, identityPath, undefined, undefined, kap),
		);
		if (done) return;
	}
	await runStdioSession(
		opts,
		binary,
		args,
		cwd,
		env,
		idDir,
		mcp,
		toolKey,
		(d) =>
			new Bridge(
				opts,
				identityPath,
				d.toolScopes,
				d.piSteering,
				undefined,
				d.kiloEvents,
				d.qwenScopes,
			),
	);
}
