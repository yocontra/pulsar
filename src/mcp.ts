import { appendFile } from "node:fs/promises";
import { join } from "node:path";
import { DaemonClient } from "./client.ts";
import { messageText } from "./format.ts";
import { idleCompactor } from "./gc.ts";
import { gitInfoAsync } from "./git.ts";
import { ACP_IDENTITY_ENV, acpRegistration } from "./harnesses/acp-identity.ts";
import {
	ACP_TOOL_KEY,
	acpToolProof,
	antigravityToolClaim,
	hostToolClaim,
} from "./harnesses/acp-tool-scope.ts";
import {
	ANTIGRAVITY_SESSION_ID,
	antigravityConversations,
	findAntigravityClient,
	verifyAntigravityRoot,
} from "./harnesses/antigravity-ident.ts";
import { codexToolThreadId } from "./harnesses/codex-ident.ts";
import { IDENTS, identFor } from "./harnesses/ident.ts";
import { kiloToolClaim } from "./harnesses/kilo-tool-scope.ts";
import { OPENCODE_SESSION_ID } from "./harnesses/opencode-ident.ts";
import { detectRegistration } from "./identity.ts";
import {
	createPluginMcpToolSyncer,
	pluginMcpToolsEnabled,
} from "./mcp/plugins.ts";
import { McpStdioServer } from "./mcp-server.ts";
import {
	nextSessionLink,
	type SessionLink,
	type SessionLinkEvent,
} from "./mcp-session-state.ts";
import {
	PULSAR_TOOL_INSTRUCTIONS,
	type PulsarToolSession,
	registerPulsarTools,
	type ToolMeta,
} from "./mcp-tools.ts";
import { stateDir } from "./paths.ts";
import { RpcError } from "./rpc.ts";
import { autoTags, envTags } from "./tags.ts";
import type { DeliveredMessage, PublicAgent, Registration } from "./types.ts";
import { PROTOCOL_VERSION } from "./types.ts";
import { VERSION } from "./version.ts";

const PROCESS_GEN = `${process.pid}.${Date.now().toString(36)}`;

export function assertManagedAcpToolSession(
	registration: Pick<Registration, "harness" | "sessionId">,
	meta: ToolMeta,
) {
	if (
		registration.harness === "antigravity" &&
		meta &&
		Object.hasOwn(meta, "antigravity.google/conversation_id") &&
		meta["antigravity.google/conversation_id"] !== registration.sessionId
	)
		throw new Error("Antigravity identified a different managed conversation.");
	const context = identFor(registration.harness)?.toolSessions;
	if (registration.harness !== "codex" && !context) return;
	const nativeSession =
		registration.harness === "codex"
			? codexToolThreadId(meta)
			: context?.sessionId(meta);
	if (!nativeSession || nativeSession !== registration.sessionId)
		throw new Error(
			"The MCP host did not verify that this call belongs to the managed session.",
		);
}

let debugTail: Promise<void> = Promise.resolve();
function debug(line: string) {
	if (!process.env.PULSAR_DEBUG) return;
	const text = `${new Date().toISOString()} [${process.pid}] ${line}\n`;
	debugTail = debugTail.then(() =>
		appendFile(join(stateDir(), "mcp-debug.log"), text).catch(() => {}),
	);
}

export class Session implements PulsarToolSession {
	readonly client = new DaemonClient();
	me: PublicAgent | null = null;
	unread: number | null = null;
	unreadAt = 0;
	private lastUsed = Date.now();
	private inflight = 0;
	private link: SessionLink = { at: "offline" };
	private retryTimer?: ReturnType<typeof setTimeout>;
	private connecting: Promise<void> | null = null;
	/** The answer to calls while the link is refused. */
	private refusal: Error | null = null;

	readonly registration: Registration;

	constructor(
		registration: Registration,
		onMessage: (m: DeliveredMessage, session: Session) => void,
	) {
		registration.capabilities ??= ["acks"];
		if (!registration.pid)
			registration.meta = { ...registration.meta, gen: PROCESS_GEN };
		this.registration = registration;
		this.client.on("message", (d) => {
			if (this.unread !== null) {
				this.unread++;
				this.unreadAt = Date.now();
			} else {
				this.unread = null;
			}
			onMessage(d as DeliveredMessage, this);
		});
		this.client.onClose(() => {
			this.me = null;
			this.unread = null;
			this.step({ type: "dropped" });
		});
	}

	private step(event: SessionLinkEvent): boolean {
		const next = nextSessionLink(this.link, event);
		if (!next) return false;
		this.link = next;
		clearTimeout(this.retryTimer);
		if (next.at === "waiting") {
			this.retryTimer = setTimeout(() => this.retry(), next.delay);
			this.retryTimer.unref();
		}
		return true;
	}

	private retry() {
		this.ensure().catch((e) => {
			if (e instanceof RpcError)
				debug(`reconnect stopped: ${e.code}: ${e.message}`);
			else debug(`reconnect failed: ${(e as Error).message}`);
		});
	}

	private readonly claimed = new Set<string>();

	private async hello(): Promise<void> {
		try {
			const r = await this.client.call<{ agent: PublicAgent; unread?: number }>(
				"hello",
				{
					protocol: PROTOCOL_VERSION,
					version: VERSION,
					registration: this.registration,
				},
			);
			this.me = r.agent;
			this.step({ type: "greeted" });
			this.unread = typeof r.unread === "number" ? r.unread : null;
			this.unreadAt = Date.now();
			const reg = this.registration;
			if (reg.meta?.acp !== "1")
				void identFor(reg.harness)
					?.onSessionReady?.(reg)
					.catch((err) =>
						debug(`native delivery setup failed: ${(err as Error).message}`),
					);
		} catch (e) {
			const reg = this.registration;
			const late =
				reg.meta?.acp === "1" || reg.meta?.nativeToolContext === "1"
					? null
					: identFor(reg.harness)?.lateSession;
			if (
				(e as { code?: string }).code !== "session_claimed" ||
				!late ||
				!reg.sessionId
			)
				throw e;
			this.claimed.add(reg.sessionId);
			await late.adopt(reg, await late.find(reg, this.claimed));
			await this.client.connect(true);
			return this.hello();
		}
	}

	ensure(): Promise<void> {
		if (this.link.at === "closed")
			return Promise.reject(new RpcError("closed", "this session was closed"));
		if (this.client.connected && this.me) return Promise.resolve();
		if (this.connecting) return this.connecting;
		if (!this.step({ type: "connect", now: Date.now() }))
			return Promise.reject(this.refusal);
		this.connecting = (async () => {
			try {
				if (!this.client.connected) await this.client.connect(true);
				await this.hello();
			} catch (e) {
				if (e instanceof RpcError) {
					this.refusal = e;
					this.step({ type: "refused", now: Date.now() });
				} else this.step({ type: "failed" });
				throw e;
			} finally {
				this.connecting = null;
			}
		})();
		return this.connecting;
	}

	async adoptSession(sessionId: string) {
		if (this.registration.sessionId === sessionId) return;
		this.registration.sessionId = sessionId;
		await this.hello();
	}

	private refreshing: Promise<void> | null = null;

	/** Parallel calls share one refresh, so none runs under the old identity. */
	refresh(): Promise<void> {
		this.refreshing ??= this.refreshNow().finally(() => {
			this.refreshing = null;
		});
		return this.refreshing;
	}

	private async refreshNow() {
		const reg = this.registration;
		if (reg.meta?.acp === "1" || reg.meta?.nativeToolContext === "1") return;
		const ident = identFor(reg.harness);
		if (reg.sessionId && reg.role === "mcp" && ident?.currentSession) {
			const now = await ident.currentSession(reg);
			if (now && now !== reg.sessionId) {
				debug(`session switched: ${reg.sessionId} -> ${now}`);
				const old = { sessionId: reg.sessionId, meta: reg.meta };
				reg.sessionId = now;
				const found = await ident.identify?.({
					pid: reg.pid,
					cwd: reg.cwd ?? process.cwd(),
					sessionId: now,
					env: process.env,
				});
				const {
					claudeName: _n,
					harnessName: _h,
					harnessNameSource: _s,
					...meta
				} = reg.meta ?? {};
				reg.meta = { ...meta, ...found?.meta };
				try {
					await this.hello();
				} catch (e) {
					if (reg.sessionId === now) Object.assign(reg, old);
					throw e;
				}
			}
			return;
		}
		const late = ident?.lateSession;
		if (!late || reg.sessionId) return;
		const found = await late.find(reg, this.claimed);
		if (!found) return;
		await late.adopt(reg, found);
		await this.hello();
	}

	private async callInner<T>(
		refresh: boolean,
		method: string,
		params?: unknown,
		timeoutMs?: number,
	): Promise<T> {
		this.inflight++;
		try {
			await this.ensure();
			if (refresh) await this.refresh();
			return await this.client.call<T>(method, params, timeoutMs);
		} finally {
			this.inflight--;
			this.lastUsed = Date.now();
		}
	}

	call<T>(method: string, params?: unknown, timeoutMs?: number): Promise<T> {
		return this.callInner(true, method, params, timeoutMs);
	}

	callQuiet<T>(
		method: string,
		params?: unknown,
		timeoutMs?: number,
	): Promise<T> {
		return this.callInner(false, method, params, timeoutMs);
	}

	idle(now: number, idleMs: number): boolean {
		return this.inflight === 0 && now - this.lastUsed > idleMs;
	}

	close() {
		this.step({ type: "close" });
		this.client.close();
	}
}

function leanJit() {
	if (process.versions.bun) return;
	try {
		const v8 = process.getBuiltinModule("node:v8") as typeof import("node:v8");
		v8.setFlagsFromString("--no-opt --no-maglev --no-sparkplug");
	} catch {}
}

const IDLE_GC_MS = 30_000;
const PLUGIN_TOOLS_MS = 30_000;

export async function runMcp() {
	leanJit();
	const active = idleCompactor(IDLE_GC_MS);
	const managed = !!process.env[ACP_IDENTITY_ENV];
	const server = new McpStdioServer(
		{ name: "pulsar", version: VERSION },
		PULSAR_TOOL_INSTRUCTIONS,
	);
	server.cliArgs = Boolean(
		process.env.OMP_SESSION_ID || process.env.PI_SESSION_ID,
	);

	let baseReg: Registration | null = null;
	let baseSession: Session | null = null;
	let mcpClosing = false;

	const onMessage = (m: DeliveredMessage, session: Session) => {
		active();
		server.sendResourceUpdated("pulsar://inbox");
		if (baseReg?.harness === "antigravity") return;
		if ((m.pushed || session.me?.reach === "push") && m.priority !== "fyi")
			return;
		server.sendLog(
			"notice",
			"pulsar",
			`Message from ${m.from.name}: ${m.body.slice(0, 200)}`,
		);
	};

	const basePromise: Promise<Registration | null> = managed
		? Promise.resolve(null)
		: detectRegistration("mcp").then((reg) => {
				if (reg.harness === "antigravity")
					reg.nativeHostToken = crypto.randomUUID();
				baseReg = reg;
				if (identFor(reg.harness)?.cliArgs === true) server.cliArgs = true;
				baseSession = new Session(reg, onMessage);
				if (
					!mcpClosing &&
					reg.harness !== "codex" &&
					!(
						reg.harness === "antigravity" && reg.meta?.antigravityServer === "1"
					) &&
					!identFor(reg.harness)?.toolSessions
				) {
					const session = baseSession;
					void session.ensure().then(
						() => readPluginTools(session),
						(e) => {
							process.stderr.write(
								`pulsar: could not reach the daemon yet (${(e as Error).message}); retrying on first use\n`,
							);
						},
					);
				}
				return reg;
			});
	basePromise.catch(() => {});

	const perSession = new Map<string, Session>();
	const SESSION_IDLE_MS = 20 * 60_000;
	setInterval(() => {
		for (const [id, s] of perSession) {
			if (s.idle(Date.now(), SESSION_IDLE_MS)) {
				s.close();
				perSession.delete(id);
			}
		}
	}, 60_000).unref();

	const creating = new Map<string, Promise<Session>>();

	const warmScoped = new Map<string, Promise<DaemonClient> | DaemonClient>();

	function scopedKey(b: Registration): string {
		return `${b.harness}:${b.sessionId ?? ""}:${b.pid ?? ""}:${b.cwd ?? ""}`;
	}

	async function dialScopedClient(b: Registration): Promise<DaemonClient> {
		const client = new DaemonClient();
		try {
			await client.connect(true);
			await client.call("hello", {
				protocol: PROTOCOL_VERSION,
				version: VERSION,
				registration: { ...b, role: "cli", capabilities: [] },
			});
			return client;
		} catch (e) {
			client.close();
			throw e;
		}
	}

	function warmNextScoped(b: Registration) {
		if (mcpClosing) return;
		const key = scopedKey(b);
		if (warmScoped.has(key) || warmScoped.size >= 8) return;
		const pending = dialScopedClient(b)
			.then((client) => {
				if (mcpClosing) {
					client.close();
					throw new Error("closing");
				}
				warmScoped.set(key, client);
				client.onClose(() => {
					if (warmScoped.get(key) === client) warmScoped.delete(key);
				});
				return client;
			})
			.catch((e) => {
				if (warmScoped.get(key) === pending) warmScoped.delete(key);
				throw e;
			});
		pending.catch(() => {});
		warmScoped.set(key, pending);
	}

	async function acquireScopedClient(b: Registration): Promise<DaemonClient> {
		const key = scopedKey(b);
		const hit = warmScoped.get(key);
		if (hit) {
			warmScoped.delete(key);
			try {
				const client = hit instanceof DaemonClient ? hit : await hit;
				if (client.connected) {
					warmNextScoped(b);
					return client;
				}
				client.close();
			} catch {}
		}
		const client = await dialScopedClient(b);
		warmNextScoped(b);
		return client;
	}

	async function scopedTool(
		base: Registration,
		proof: string,
		tool: string,
		callId?: string,
		lineage?: string[],
	): Promise<PulsarToolSession> {
		const client = await acquireScopedClient(base);
		try {
			const { agent } = await client.call<{ agent: PublicAgent }>(
				callId ? "acp.tool.bind" : "claude.subagent.bind",
				{ proof, tool, ...(callId && { callId }), ...(lineage && { lineage }) },
			);
			if (!agent?.id || (!callId && !agent.id.includes("/sub:")))
				throw new Error("Pulsar could not bind this tool to its session.");
			return {
				me: agent,
				call(method, params, timeoutMs) {
					if (!client.connected)
						throw new RpcError("closed", "The scoped tool connection closed.");
					return client.call(method, params, timeoutMs);
				},
				closeTool: () => client.close(),
			};
		} catch (e) {
			client.close();
			throw e;
		}
	}

	async function sessionFor(
		meta: ToolMeta,
		args?: unknown,
		tool?: string,
	): Promise<PulsarToolSession> {
		const base = await basePromise;
		if (
			args &&
			typeof args === "object" &&
			Object.hasOwn(args, "sourceProof")
		) {
			const proof = (args as { sourceProof?: unknown }).sourceProof;
			if (
				base?.harness !== "claude" ||
				typeof proof !== "string" ||
				!/^[0-9a-f]{32,64}$/.test(proof) ||
				!tool
			)
				throw new Error("Invalid Claude child tool proof.");
			return scopedTool(base, proof, tool);
		}
		if (!base) {
			const registration = await acpRegistration("mcp");
			if (!registration)
				throw new Error("The managed ACP session is unavailable");
			if (registration.harness === "qwen") {
				if (!tool || !args || typeof args !== "object")
					throw new Error(
						"Qwen Code did not identify the invoking conversation.",
					);
				const { _pulsarQwen: call, ...rest } = args as Record<string, unknown>,
					key = process.env[ACP_TOOL_KEY];
				const proof = key && acpToolProof(key, call, tool, rest);
				if (!proof || typeof call !== "string")
					throw new Error(
						"Qwen Code did not identify the invoking conversation.",
					);
				return scopedTool(registration, proof, tool, call);
			}
			if (registration.harness === "kilo") {
				const key = process.env[ACP_TOOL_KEY];
				const claim =
					key &&
					tool &&
					registration.sessionId &&
					kiloToolClaim(key, registration.sessionId, tool, args);
				if (!tool || !claim)
					throw new Error("Kilo did not identify the invoking conversation.");
				return scopedTool(
					registration,
					claim.proof,
					tool,
					claim.callId,
					claim.path,
				);
			}

			if (
				(registration.harness === "antigravity" ||
					registration.harness === "opencode") &&
				registration.meta?.acpToolScope === "1"
			) {
				const key = process.env[ACP_TOOL_KEY];
				const source = meta?.["ai.opencode/sessionID"];
				const claim =
					key &&
					tool &&
					registration.sessionId &&
					(registration.harness === "antigravity"
						? antigravityToolClaim(key, registration.sessionId, meta, tool)
						: typeof source === "string" &&
							OPENCODE_SESSION_ID.test(source) &&
							hostToolClaim(key, registration.sessionId, source, tool));
				if (!claim || !tool)
					throw new Error(
						"The provider did not verify the invoking conversation.",
					);
				return scopedTool(registration, claim.proof, tool, claim.callId);
			}
			if (
				registration.harness === "claude" &&
				(registration.meta?.acpToolScope === "1" || !!process.env[ACP_TOOL_KEY])
			) {
				const callId = meta?.["claudecode/toolUseId"],
					key = process.env[ACP_TOOL_KEY];
				const proof = key && acpToolProof(key, callId, tool, args);
				if (!proof || !tool || typeof callId !== "string")
					throw new Error("This call has no verified Claude tool identity.");
				return scopedTool(registration, proof, tool, callId);
			}
			assertManagedAcpToolSession(registration, meta);
			baseSession ??= new Session(registration, onMessage);
			return baseSession;
		}
		const agy =
			base.harness === "antigravity" &&
			meta &&
			Object.hasOwn(meta, "antigravity.google/conversation_id");
		if (
			agy ||
			(base.harness === "codex" && meta && Object.hasOwn(meta, "threadId"))
		) {
			const id = agy
				? meta["antigravity.google/conversation_id"]
				: codexToolThreadId(meta);
			const root = agy ? meta["antigravity.google/root_conversation_id"] : null;
			if (
				typeof id !== "string" ||
				!id ||
				(agy &&
					(!ANTIGRAVITY_SESSION_ID.test(id) ||
						typeof root !== "string" ||
						!ANTIGRAVITY_SESSION_ID.test(root)))
			)
				throw new Error(
					agy
						? "Antigravity did not identify the invoking conversation."
						: "Codex did not supply a valid invoking thread ID.",
				);
			if (agy && base.meta?.antigravityServer === "1") {
				if (!(await verifyAntigravityRoot(base.pid, root as string)))
					throw new Error("Antigravity did not verify the root conversation.");
				if (id !== root) {
					const { antigravityChildOf } = await import(
						"./harnesses/antigravity-children.ts"
					);
					if (
						!antigravityChildOf(antigravityConversations(), root as string, id)
					)
						throw new Error(
							"Antigravity did not verify this child conversation.",
						);
				}
				const key = `${base.harness}:${id}`;
				const known = perSession.get(key);
				if (known) return known;
				let pending = creating.get(key);
				if (!pending) {
					pending = (async () => {
						const { savedAntigravitySummary } = await import(
							"./harnesses/antigravity-status.ts"
						);
						const sessionCwd =
							savedAntigravitySummary(
								antigravityConversations(),
								root as string,
							)?.cwd ?? base.cwd;
						const git = await gitInfoAsync(sessionCwd, { lane: "user" });
						const client =
							id !== root
								? await findAntigravityClient(root as string, (r) => r === root)
								: null;
						const s = new Session(
							{
								harness: "antigravity",
								sessionId: id,
								pid: id === root ? null : (client?.pid ?? base.pid),
								cwd: sessionCwd,
								project: git.project,
								branch: git.branch,
								tags: [...autoTags("antigravity", git), ...envTags()],
								role: "cli",
								meta: {
									nativeToolContext: "1",
									...(id === root
										? { antigravityServer: "1" }
										: { nativeRootSessionId: root as string }),
								},
							},
							onMessage,
						);
						perSession.set(key, s);
						return s;
					})().finally(() => creating.delete(key));
					creating.set(key, pending);
				}
				return pending;
			}
			if (agy) {
				await baseSession?.ensure();
				if (baseSession && baseSession.registration.sessionId !== root) {
					await baseSession.refresh();
				}
				if (
					baseSession &&
					typeof root === "string" &&
					baseSession.registration.sessionId !== root &&
					(await verifyAntigravityRoot(
						baseSession.registration.pid ?? base.pid,
						root,
					))
				) {
					await baseSession.adoptSession(root);
				}
				if (baseSession?.registration.sessionId !== root)
					throw new Error("Antigravity did not verify the root conversation.");
				if (id === root) return baseSession!;
			}
			const key = `${base.harness}:${id}`;
			const existing = perSession.get(key);
			if (existing) return existing;
			if (!agy && baseSession?.me && baseSession.registration.sessionId === id)
				return baseSession;
			const session = new Session(
				{
					...base,
					sessionId: id,
					meta: {
						...base.meta,
						nativeToolContext: "1",
						...(typeof root === "string" ? { nativeRootSessionId: root } : {}),
					},
				},
				onMessage,
			);
			perSession.set(key, session);
			return session;
		}
		for (const driver of IDENTS) {
			const tool = driver.toolSessions;
			if (!tool || (base.harness !== driver.id && base.harness !== "unknown"))
				continue;
			const sessionId = tool.sessionId(meta);
			if (!sessionId) continue;
			const key = `${driver.id}:${sessionId}`;
			const known = perSession.get(key);
			if (known) return known;
			let pending = creating.get(key);
			if (!pending) {
				pending = (async () => {
					const nativeCwd = await tool.cwd(sessionId);
					if (!nativeCwd && base.harness === "unknown")
						throw new Error(
							"The invoking OpenCode session could not be verified.",
						);
					const cwd = nativeCwd ?? base.cwd;
					const git = await gitInfoAsync(cwd, { lane: "user" });
					const s = new Session(
						{
							harness: driver.id,
							sessionId,
							pid: null,
							cwd,
							project: git.project,
							branch: git.branch,
							tags: [...autoTags(driver.id, git), ...envTags()],
							role: "mcp",
						},
						onMessage,
					);
					perSession.set(key, s);
					return s;
				})().finally(() => creating.delete(key));
				creating.set(key, pending);
			}
			return pending;
		}
		if (base.harness === "codex" && base.meta?.codexShared === "1")
			throw new Error("Codex did not identify the calling thread.");
		if (base.harness === "antigravity" && tool)
			throw new Error(
				"Antigravity did not supply the tool call's conversation ID.",
			);
		if (identFor(base.harness)?.toolSessions)
			throw new Error(
				"OpenCode did not identify the calling session. Call Pulsar from a session using a host that supplies its session ID.",
			);
		return baseSession!;
	}

	const pluginTools = pluginMcpToolsEnabled()
		? createPluginMcpToolSyncer({
				target: {
					tool: (tool) => server.tool(tool),
					deleteTool: (name) => server.deleteTool(name),
					onToolsListChanged: () => server.sendToolsListChanged(),
				},
				sessionFor,
				active,
			})
		: null;
	let pluginToolsAt = 0;
	/** Read the tools of the plugins, at most once in PLUGIN_TOOLS_MS. */
	function readPluginTools(session: unknown) {
		if (!pluginTools || !(session instanceof Session)) return;
		if (Date.now() - pluginToolsAt < PLUGIN_TOOLS_MS) return;
		pluginToolsAt = Date.now();
		pluginTools.sync(session).catch((e) => {
			pluginToolsAt = 0;
			debug(`plugin tools not read: ${(e as Error).message}`);
		});
	}

	registerPulsarTools(
		(tool) => server.tool(tool),
		async (...call) => {
			const session = await sessionFor(...call);
			readPluginTools(session);
			return session;
		},
		active,
	);

	server.resource({
		uri: "pulsar://inbox",
		name: "inbox",
		title: "Pulsar inbox",
		description: "Messages waiting for this agent",
		mimeType: "text/plain",
		read: async (meta) => {
			const r = await (await sessionFor(meta, undefined, "inbox")).call<{
				messages: DeliveredMessage[];
			}>("inbox", { markRead: false });
			return r.messages.length
				? r.messages.map(messageText).join("\n")
				: "No unread messages.";
		},
	});

	const exit = () => {
		mcpClosing = true;
		for (const entry of warmScoped.values()) {
			if (entry instanceof DaemonClient) entry.close();
			else
				void entry.then(
					(c) => c.close(),
					() => {},
				);
		}
		warmScoped.clear();
		baseSession?.close();
		for (const s of perSession.values()) s.close();
		process.exit(0);
	};
	process.stdin.on("end", exit);
	process.stdin.on("close", exit);
	server.listen();
	active();
}
