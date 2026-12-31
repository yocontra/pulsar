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
import { link, lstat, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { Readable, Writable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import type {
	AgentCapabilities,
	ClientApp,
	ClientConnection,
	InitializeResponse,
	LoadSessionResponse,
	McpServerStdio,
	NewSessionResponse,
	SessionUpdate,
	Stream,
} from "@agentclientprotocol/sdk";
import { ndJsonStream } from "@agentclientprotocol/sdk";
import { DaemonClient } from "../client.ts";
import type { LaunchSettings } from "../http/wire.ts";
import { ensureDir, stateDir } from "../paths.ts";
import { RpcError } from "../rpc.ts";
import { acpImageDirectory } from "../transcripts/acp-images.ts";
import type { TranscriptEvent } from "../transcripts/types.ts";
import { PROTOCOL_VERSION, type PublicAgent } from "../types.ts";
import { killTree, platformCommandAsync } from "../win-command.ts";
import { acpTranscriptUpdate } from "./acp-content.ts";
import { ACP_IDENTITY_ENV, ACP_UNSCOPED_SHELL } from "./acp-identity.ts";
import { type AcpMediaRef, AcpMediaWriter } from "./acp-media.ts";
import { PI_ACP_STEERING, PiAcpSteering } from "./acp-pi-steering.ts";
import { planKey } from "./acp-plan.ts";
import type { AcpSteerTurn } from "./acp-steering.ts";
import { AcpToolResults, acpToolMedia } from "./acp-tool-results.ts";
import { AcpToolScopes } from "./acp-tool-scope.ts";
import {
	acpChildrenIndexPath,
	acpTranscriptPath,
	acpUsagePath,
} from "./acp-transcript.ts";
import { vibeSteeringCommand } from "./acp-vibe-steering.ts";
import {
	childEditDirectory,
	namespacedChild,
} from "./antigravity-child-edits.ts";
import { codewhaleMcpConfig } from "./codewhale-mcp.ts";
import { KiloEvents } from "./kilo-events.ts";
import { prepareKiloPlugin } from "./kilo-plugin.ts";
import type { KimiKapAgent } from "./kimi-kap-agent.ts";
import { QwenToolScopes } from "./qwen-tool-scope.ts";

export const SETUP_MS = 30_000;
export const MAX_PROMPT = 256 * 1024;
export const MAX_SETUP = 1024 * 1024;
export const MAX_REPLAY = 16 * 1024 * 1024;
export const MAX_TEXT = 64 * 1024;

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

export type ChildEditLoc = {
	child: string;
	call: string;
	offset: number;
	length: number;
};

export type RootReplay = {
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

export type ReplayTurn = AcpSteerTurn & {
	replay?: RootReplay;
	delivered: boolean;
	printed: boolean;
	permissions: Map<string, () => void>;
};

export const isErrno = (e: unknown, code: string) =>
	(e as NodeJS.ErrnoException)?.code === code;
export const cancelSig = (ms: number) => ({
	cancellationSignal: AbortSignal.timeout(ms),
	stopWaitingOnCancel: true,
});
/** How long to wait for the exit code after the agent closed its output. */
const EXIT_REPORT_MS = 500;
const onAbort = (s: AbortSignal) =>
	new Promise<void>((done) =>
		s.aborted
			? done()
			: s.addEventListener("abort", () => done(), { once: true }),
	);

const words = (s: string) => new Set(s.split(" "));
const DEFERRED_MCP = words("kimi kilo qwen");
const META_UPDATES = words(
	"available_commands_update config_option_update current_mode_update session_info_update usage_update",
);
const REPLAY_UPDATES = words(
	"agent_message_chunk agent_thought_chunk user_message_chunk tool_call tool_call_update compaction_update compaction_summary_chunk",
);
const PLAN_UPDATES = words("plan plan_update plan_removed");
const EXTRA_UPDATES = words(
	"notice subagent_update session_message session_message_chunk",
);

export function indexChildEdit(archive: string, loc: ChildEditLoc) {
	try {
		const dir = childEditDirectory(archive, loc.child);
		mkdirSync(dir, { recursive: true, mode: 0o700 });
		const tmp = join(dir, `${randomUUID()}.tmp`);
		writeFileSync(tmp, `${loc.offset}:${loc.length}`, {
			mode: 0o600,
			flag: "wx",
		});
		renameSync(tmp, join(dir, loc.call));
	} catch (err) {
		console.error("ACP child edit index unavailable", err);
	}
}

export async function hasTranscript(path: string) {
	const info = await lstat(path).catch((e) =>
		isErrno(e, "ENOENT") ? null : Promise.reject(e),
	);
	if (info && !info.isFile()) throw new Error("Invalid ACP transcript file");
	return info !== null;
}

export async function reusedSessionId(harness: string, sid: string) {
	const client = new DaemonClient();
	try {
		await client.connect(false);
		await client.call(
			"hello",
			{ protocol: PROTOCOL_VERSION, registration: { role: "cli" } },
			1000,
		);
		const list = await client.call<PublicAgent[]>(
			"list",
			{ selector: `harness=${harness}` },
			1000,
		);
		const live = list.find((a) => a.harness === harness && a.sessionId === sid);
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
		`ACP returned a session ID that Pulsar has already recorded for ${harness}: ${sid}. Reopen the saved conversation with --resume if intended.`,
	);
}

export async function checkArchivePaths(
	harness: string,
	paths: string[],
	sid: string,
	onConflict: () => void,
) {
	for (const p of paths) {
		const exists = await lstat(p).then(
			() => true,
			(e) => (isErrno(e, "ENOENT") ? false : Promise.reject(e)),
		);
		if (exists) {
			onConflict();
			throw await reusedSessionId(harness, sid);
		}
	}
}

export async function claimTranscript(
	harness: string,
	path: string,
	sid: string,
	stopSignal: AbortSignal,
	beforeOpen: () => void,
	onConflict: () => void,
) {
	await checkArchivePaths(
		harness,
		[acpUsagePath(path), acpChildrenIndexPath(path), acpImageDirectory(path)],
		sid,
		onConflict,
	);
	stopSignal.throwIfAborted();
	beforeOpen();
	try {
		return openSync(path, "ax", 0o600);
	} catch (e) {
		if (!isErrno(e, "EEXIST")) throw e;
		onConflict();
		throw await reusedSessionId(harness, sid);
	}
}

export async function discardRootReplay(replay?: RootReplay) {
	if (!replay || replay.fd < 0) return;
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

export async function openLoadedTranscript(
	opts: AcpBridgeOptions,
	path: string,
	signal: AbortSignal,
	replay?: RootReplay,
) {
	if (replay) {
		if (replay.error) throw replay.error;
		if (replay.partial || replay.partialChildren)
			recordRow(
				opts,
				undefined,
				{
					role: "system",
					kind: "system",
					text: "Provider history is partial. Some entries exceeded Pulsar’s replay size limits.",
				},
				replay,
				true,
			);
		if (!replay.partial && opts.harness === "antigravity" && opts.sessionId) {
			const { restoreAntigravityReplayMedia } = await import(
				"./antigravity-replay-media.ts"
			);
			await restoreAntigravityReplayMedia(
				opts.sessionId,
				replay.path,
				replay.bytes,
				MAX_REPLAY,
				replay.media,
				opts.env?.HOME,
			);
		}
		signal.throwIfAborted();
		try {
			await link(replay.path, path);
			replay.published = true;
			for (const loc of replay.childEditLocations ?? [])
				indexChildEdit(path, loc);
		} catch (e) {
			if (!isErrno(e, "EEXIST") || !(await hasTranscript(path))) throw e;
		}
	}
	return openSync(path, "a", 0o600);
}

export function recordRow(
	opts: AcpBridgeOptions,
	activeSid: string | undefined,
	event: Omit<TranscriptEvent, "id" | "ts"> & {
		id?: string;
		acpImages?: AcpMediaRef[];
	},
	replay?: RootReplay,
	notice = false,
	fd?: number,
) {
	const file = replay?.fd ?? fd;
	if (file === undefined) return;
	try {
		const { text, ...rest } = event;
		const sid = activeSid ?? opts.sessionId;
		const scope =
			opts.harness === "antigravity"
				? namespacedChild(sid, rest.tool?.callId)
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
		const len = Buffer.byteLength(line) + 1;
		if (len > MAX_TEXT * 4 + 1) {
			if (replay) replay.partial = true;
			return;
		}
		if (replay && replay.bytes + len > MAX_REPLAY - (notice ? 0 : 1024)) {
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
		if (indexed && scope && sid && bytes === len) {
			const loc = { ...scope, offset, length: len };
			if (replay) {
				replay.childEditLocations ??= [];
				replay.childEditLocations.push(loc);
			} else indexChildEdit(acpTranscriptPath(opts.harness, sid), loc);
		}
		if (replay) {
			if (bytes !== len) throw new Error("Incomplete ACP transcript write");
			replay.bytes += bytes;
		}
	} catch (e) {
		if (replay) throw e;
		console.error("ACP transcript write failed", e);
	}
}

export function providerHistory(caps?: AgentCapabilities) {
	return (
		process.env.PULSAR_ACP_HISTORY === "provider" && caps?.loadSession === true
	);
}
export async function openAcpSession(
	conn: ClientConnection,
	harness: string,
	reqId: string | undefined,
	caps: AgentCapabilities | undefined,
	session: { cwd: string; mcpServers: McpServerStdio[] },
	startup: { cancellationSignal: AbortSignal; stopWaitingOnCancel: boolean },
	agentInfo: InitializeResponse["agentInfo"],
	onRootReplay?: (r: (ReplayTurn & { replay: RootReplay }) | undefined) => void,
) {
	const memory = providerHistory(caps);
	const existing =
		reqId && !memory
			? await hasTranscript(acpTranscriptPath(harness, reqId))
			: false;
	const canResume = caps?.sessionCapabilities?.resume != null;
	const localOnly =
		agentInfo?.name === "deepagents-acp" && agentInfo.version === "0.0.1";
	const canLoad = caps?.loadSession === true && !localOnly;
	startup.cancellationSignal.throwIfAborted();
	let state: LoadSessionResponse | undefined;
	let sid: unknown = reqId;
	let rootReplay: (ReplayTurn & { replay: RootReplay }) | undefined;
	if (!reqId) {
		const opened = await conn.agent.request<NewSessionResponse>(
			"session/new",
			session,
			startup,
		);
		sid = opened?.sessionId;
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
			rootReplay = {
				replay: {
					path: staged,
					media: new AcpMediaWriter(path, "replay", MAX_REPLAY),
					fd: memory ? -1 : openSync(staged, "ax", 0o600),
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
			onRootReplay?.(rootReplay);
		}
		try {
			state = await conn.agent.request<LoadSessionResponse>(
				loads ? "session/load" : "session/resume",
				{ ...session, sessionId: reqId },
				startup,
			);
		} catch (e) {
			onRootReplay?.(undefined);
			await discardRootReplay(rootReplay?.replay);
			throw e;
		}
		if (
			state &&
			typeof state === "object" &&
			"sessionId" in state &&
			state.sessionId !== reqId
		) {
			onRootReplay?.(undefined);
			await discardRootReplay(rootReplay?.replay);
			throw new Error(
				`${harness} returned a different session ID while reopening the conversation`,
			);
		}
	}
	if (
		typeof sid !== "string" ||
		!sid ||
		sid.length > 200 ||
		sid.includes("%2F") ||
		/\p{Cc}/u.test(sid)
	) {
		onRootReplay?.(undefined);
		await discardRootReplay(rootReplay?.replay);
		throw new Error("ACP returned an invalid session ID");
	}
	return { sessionId: sid, state, canResume, canLoad, rootReplay };
}

export class SetupBuffer {
	readonly partialSetup = new Set<string>();
	readonly updates: Array<{
		sessionId: string;
		update: SessionUpdate;
		plan?: { key: string; bytes: number };
	}> = [];
	readonly budget = {
		history: { count: 0, bytes: 0 },
		metadata: { count: 0, bytes: 0 },
		plans: { count: 0, bytes: 0 },
	};
	private bufferedMediaBytes = 0;

	consumeStartupConfig(sid: string, apply: (u: SessionUpdate) => void) {
		for (const p of this.updates.splice(0)) {
			if (
				p.sessionId === sid &&
				p.update.sessionUpdate === "config_option_update"
			) {
				this.budget.metadata.count = Math.max(
					0,
					this.budget.metadata.count - 1,
				);
				this.budget.metadata.bytes = Math.max(
					0,
					this.budget.metadata.bytes -
						Buffer.byteLength(JSON.stringify(p.update)),
				);
				apply(p.update);
			} else this.updates.push(p);
		}
	}

	buffer(
		sid: string,
		raw: SessionUpdate,
		targetSid: string | undefined,
		readingReplay: boolean,
		rootReplay: (ReplayTurn & { replay: RootReplay }) | undefined,
		onReplay: (
			turn: ReplayTurn & { replay: RootReplay },
			raw: SessionUpdate,
			update: SessionUpdate,
			att: AcpMediaRef | null,
			toolMedia?: AcpMediaRef[],
		) => void,
		onCompaction: (
			sid: string,
			u: Extract<
				SessionUpdate,
				{ sessionUpdate: "compaction_update" | "compaction_summary_chunk" }
			>,
			turn: ReplayTurn,
		) => void,
		flushBlock: (turn: ReplayTurn) => void,
	) {
		let pendingMedia = 0;
		const update = acpTranscriptUpdate(raw, (enc) => {
			if (
				(sid === targetSid &&
					raw.sessionUpdate !== "session_message" &&
					raw.sessionUpdate !== "session_message_chunk") ||
				enc.length + pendingMedia + this.bufferedMediaBytes > MAX_SETUP / 2
			)
				return false;
			pendingMedia += enc.length;
			return true;
		});
		const kind = update.sessionUpdate;
		let b = this.budget.history;
		let key: string | undefined;
		if (META_UPDATES.has(kind)) b = this.budget.metadata;
		else if (REPLAY_UPDATES.has(kind)) {
			if (sid === targetSid) {
				if (
					readingReplay &&
					rootReplay &&
					!rootReplay.replay.error &&
					!rootReplay.replay.full
				) {
					const { replay } = rootReplay;
					try {
						if (
							update.sessionUpdate === "compaction_update" ||
							update.sessionUpdate === "compaction_summary_chunk"
						) {
							onCompaction(sid, update, rootReplay);
						} else if (Buffer.byteLength(JSON.stringify(update)) > MAX_SETUP) {
							flushBlock(rootReplay);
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
							onReplay(rootReplay, raw, update, att, toolMedia);
						}
					} catch (e) {
						replay.error = new Error("ACP history replay write failed", {
							cause: e,
						});
					}
				}
				return;
			}
		} else if (PLAN_UPDATES.has(kind)) {
			b = this.budget.plans;
			key = planKey(sid, update as Parameters<typeof planKey>[1]);
			const idx = this.updates.findIndex((x) => x.plan?.key === key);
			if (idx >= 0) {
				b.count--;
				b.bytes -= this.updates[idx]!.plan!.bytes;
				this.updates.splice(idx, 1);
			}
		} else if (!EXTRA_UPDATES.has(kind)) return;
		const bytes = Buffer.byteLength(JSON.stringify(update));
		if (b.count >= 200 || b.bytes + bytes > MAX_SETUP) {
			if (b === this.budget.history && readingReplay) {
				const owner =
					update.sessionUpdate === "subagent_update" ? update.sessionId : sid;
				if (this.partialSetup.size < 200) this.partialSetup.add(owner);
				if (rootReplay) {
					if (owner === targetSid) rootReplay.replay.partial = true;
					else rootReplay.replay.partialChildren = true;
				}
			}
			return;
		}
		b.count++;
		b.bytes += bytes;
		this.bufferedMediaBytes += pendingMedia;
		this.updates.push({
			sessionId: sid,
			update,
			...(key && { plan: { key, bytes } }),
		});
	}
}

async function prepareStdioTransport(
	opts: AcpBridgeOptions,
	binary: string,
	args: string[],
	cwd: string,
	env: NodeJS.ProcessEnv,
	idDir: string,
	mcp: McpServerStdio,
	toolKey?: string,
) {
	let mcpServers = DEFERRED_MCP.has(opts.harness) ? [] : [mcp];
	let qwenScopes: QwenToolScopes | undefined;
	let scopedKilo = false;
	let kiloEvents: KiloEvents | undefined;
	let piSteering: PiAcpSteering | undefined;
	if (opts.harness === "qwen" && toolKey) {
		qwenScopes = new QwenToolScopes(idDir, toolKey);
		if (await qwenScopes.start(env)) mcpServers = [mcp];
	} else if (opts.harness === "kilo" && toolKey) {
		const key = randomUUID();
		const path = join(idDir, "kilo.sock");
		scopedKilo = await prepareKiloPlugin(env, idDir, toolKey, { path, key });
		if (scopedKilo) {
			kiloEvents = new KiloEvents(path, key);
			await kiloEvents.listen();
			mcpServers = [mcp];
		}
	} else if (opts.harness === "codewhale") {
		env.CODEWHALE_MCP_CONFIG = await codewhaleMcpConfig(
			binary,
			cwd,
			env,
			idDir,
			mcp,
		);
		mcpServers = [];
	} else if (
		opts.harness === "deepagents-code" &&
		!args.some((a) => a === "--no-mcp" || a.split("=")[0] === "--mcp-config")
	) {
		const id = createHash("sha256")
			.update(resolve(stateDir()))
			.digest("hex")
			.slice(0, 12);
		const path = join(idDir, "mcp.json");
		const cfg = {
			mcpServers: {
				[`pulsar_managed_${id}`]: {
					command: mcp.command,
					args: mcp.args,
					env: Object.fromEntries(mcp.env.map((e) => [e.name, e.value])),
				},
			},
		};
		await writeFile(path, JSON.stringify(cfg), { mode: 0o600, flag: "wx" });
		args.push("--mcp-config", path);
		mcpServers = [];
	} else if (opts.harness === "pi") {
		const path = join(idDir, "pi");
		const cand = new PiAcpSteering(path);
		try {
			await cand.listen();
			env[PI_ACP_STEERING] = path;
			piSteering = cand;
		} catch {
			cand.close();
		}
	}
	return { mcpServers, qwenScopes, scopedKilo, kiloEvents, piSteering };
}

export interface BridgeHost {
	enqueue(p: { text: string }): void;
	start(
		stream: Stream | { open(app: ClientApp): ClientConnection },
		pid: number,
		stopSignal: AbortSignal,
		mcp: McpServerStdio[],
	): Promise<{ sessionId: string; connection: ClientConnection }>;
	confirmKimiSend(
		req: import("./kimi-kap-sender.ts").KimiSendConfirmation,
	): Promise<unknown>;
	stopTerminalOutput(): void;
	close(): Promise<void>;
}

export async function runKapSession(
	opts: AcpBridgeOptions,
	binary: string,
	cwd: string,
	env: NodeJS.ProcessEnv,
	idDir: string,
	makeBridge: (kap: KimiKapAgent) => BridgeHost,
): Promise<boolean> {
	const ctrl = new AbortController();
	let client: import("./kimi-kap-client.ts").KimiKapClient | undefined;
	let bridge: BridgeHost | undefined;
	let kap: KimiKapAgent | undefined;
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
		const hostPath = await kimiKapPath(idDir, env.PATH);
		client = await KimiKapClient.start(
			binary,
			cwd,
			{ ...env, PATH: hostPath, [ACP_IDENTITY_ENV]: ACP_UNSCOPED_SHELL },
			ctrl.signal,
		);
		kap = new KimiKapAgent(client, cwd, markKimiKapOwner);
		bridge = makeBridge(kap);
		const [b, k, c] = [bridge, kap, client];
		await runLifecycle(
			(text) => b.enqueue({ text }),
			ctrl,
			opts.initialPrompt,
			async () => {
				const { connection, sessionId } = await b.start(
					{ open: (app) => app.connect(k.app) },
					c.pid,
					ctrl.signal,
					[],
				);
				const { KimiKapSender } = await import("./kimi-kap-sender.ts");
				k.sender = new KimiKapSender((req) => b.confirmKimiSend(req));
				console.error(`Kimi KAP session ${sessionId}`);
				return { races: [c.closed, connection.closed] };
			},
			async () => {
				k.close();
				await k.sender?.close();
				await b.close();
				await c.close();
			},
		);
		if (!ctrl.signal.aborted) throw new Error("Kimi managed owner closed");
		return true;
	} catch (e) {
		if (client || opts.sessionId || ctrl.signal.aborted) throw e;
		fallback = true;
		return false;
	} finally {
		if (!client) {
			kap?.close();
			await kap?.sender?.close();
			await bridge?.close();
		}
		if (!fallback) await rm(idDir, { recursive: true, force: true });
	}
}

export async function runStdioSession(
	opts: AcpBridgeOptions,
	binary: string,
	args: string[],
	cwd: string,
	env: NodeJS.ProcessEnv,
	idDir: string,
	mcp: McpServerStdio,
	toolKey: string | undefined,
	makeBridge: (deps: {
		toolScopes?: AcpToolScopes;
		piSteering?: PiAcpSteering;
		kiloEvents?: KiloEvents;
		qwenScopes?: QwenToolScopes;
	}) => BridgeHost,
) {
	const { mcpServers, qwenScopes, scopedKilo, kiloEvents, piSteering } =
		await prepareStdioTransport(
			opts,
			binary,
			args,
			cwd,
			env,
			idDir,
			mcp,
			toolKey,
		);
	let cleanupOwned = false;
	try {
		const [prog, launchArgs] = (opts.harness === "mistral-vibe"
			? await vibeSteeringCommand(binary, args, cwd, env.PATH ?? "")
			: undefined) ?? [binary, args];
		const run = await platformCommandAsync(prog, launchArgs, { env, cwd });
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
		const spawnError = new Promise<never>((_r, rej) =>
			child.once("error", rej),
		);
		const bridge = makeBridge({
			toolScopes:
				toolKey && (opts.harness !== "kilo" || scopedKilo)
					? new AcpToolScopes(toolKey)
					: undefined,
			piSteering,
			kiloEvents,
			qwenScopes,
		});
		cleanupOwned = true;
		const ctrl = new AbortController();
		const stopOutput = () => bridge.stopTerminalOutput();
		process.stdout.on("error", stopOutput);
		try {
			await runLifecycle(
				(text) => bridge.enqueue({ text }),
				ctrl,
				opts.initialPrompt,
				async () => {
					await Promise.race([
						spawnError,
						new Promise<void>((done) => child.once("spawn", done)),
					]);
					ctrl.signal.throwIfAborted();
					if (!child.pid) throw new Error("ACP agent did not start");
					await piSteering?.own(child.pid);
					const stream = ndJsonStream(
						Writable.toWeb(child.stdin),
						Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>,
						{ maxMessageBytes: 8 * 1024 * 1024 },
					);
					const { connection, sessionId } = await bridge.start(
						stream,
						child.pid,
						ctrl.signal,
						mcpServers,
					);
					if (connection.signal.aborted)
						throw new Error("ACP connection closed during startup");
					console.error(`ACP session ${sessionId}`);
					return {
						races: [
							spawnError,
							ended.then(({ code, signal }) => {
								throw new Error(`ACP agent exited (${signal ?? code})`);
							}),
							// The output closes before the exit is known. The exit says more.
							connection.closed.then(async () => {
								await Promise.race([
									ended,
									delay(EXIT_REPORT_MS, undefined, { ref: false }),
								]);
								const { exitCode, signalCode } = child;
								throw new Error(
									exitCode === null && signalCode === null
										? "ACP connection closed"
										: `ACP agent exited (${signalCode ?? exitCode})`,
								);
							}),
						],
					};
				},
				async () => {
					try {
						await bridge.close();
					} finally {
						try {
							const sig = (s: NodeJS.Signals) =>
								run.windowsVerbatimArguments && child.pid
									? killTree(child.pid, s)
									: child.kill(s);
							sig("SIGTERM");
							const t = setTimeout(() => sig("SIGKILL"), 1000);
							try {
								if (child.pid) await ended;
							} finally {
								clearTimeout(t);
							}
						} finally {
							await rm(idDir, { recursive: true, force: true });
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
				await opts.onAuthenticationRequired?.();
				const hint =
					opts.harness === "antigravity"
						? "Run agy acp --login"
						: "Sign in with its CLI";
				throw new Error(
					`${opts.harness} requires authentication. ${hint}, then start the ACP session again.`,
					{
						cause: error,
					},
				);
			}
			throw error;
		}
	} finally {
		if (!cleanupOwned) {
			qwenScopes?.close();
			kiloEvents?.close();
			piSteering?.close();
			await rm(idDir, { recursive: true, force: true });
		}
	}
}

async function runLifecycle(
	enqueue: (text: string) => void,
	ctrl: AbortController,
	initialPrompt: string | undefined,
	start: () => Promise<{ races: Promise<unknown>[] }>,
	cleanup: () => Promise<void>,
) {
	const sigs = ["SIGTERM", "SIGINT", "SIGHUP"] as const;
	const stop = () => ctrl.abort();
	for (const s of sigs) process.once(s, stop);
	let stopInput: (() => void) | undefined;
	try {
		const { races } = await start();
		if (initialPrompt) enqueue(initialPrompt);
		stopInput = readPromptLines(enqueue);
		await Promise.race([onAbort(ctrl.signal), ...races]);
	} finally {
		for (const s of sigs) process.removeListener(s, stop);
		stopInput?.();
		await cleanup();
	}
}

function readPromptLines(line: (text: string) => void): () => void {
	let frags: Buffer[] = [];
	let bytes = 0;
	let over = false;
	const finish = () => {
		if (over) console.error("ACP prompt exceeds the size limit");
		else if (bytes)
			line(Buffer.concat(frags, bytes).toString("utf8").replace(/\r$/, ""));
		frags = [];
		bytes = 0;
		over = false;
	};
	const read = (chunk: Buffer) => {
		let i = 0;
		while (i < chunk.length) {
			const nl = chunk.indexOf(10, i);
			const end = nl === -1 ? chunk.length : nl;
			const len = end - i;
			if (!over && bytes + len <= MAX_PROMPT) {
				if (len) frags.push(Buffer.from(chunk.subarray(i, end)));
				bytes += len;
			} else {
				over = true;
				frags = [];
			}
			if (nl === -1) break;
			finish();
			i = nl + 1;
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
