import { access, chmod, unlink } from "node:fs/promises";
import { connect, createServer, type Server, type Socket } from "node:net";
import { inodeOf } from "../daemon-lock.ts";
import { exec } from "../exec.ts";
import { gitInfoAsync } from "../git.ts";
import {
	antigravityMcpHost,
	antigravityProcess,
	legacyMcpGeneration,
} from "../harnesses/antigravity-ident.ts";
import { driverFor } from "../harnesses/index.ts";
import { ompWorkerKind } from "../harnesses/simple-ident.ts";
import { daemonLog } from "../log.ts";
import { isPipe } from "../paths.ts";
import { freshProcessSnapshot, processStart } from "../processes.ts";
import { type Frame, RpcError, readFrames, writeFrame } from "../rpc.ts";
import type { Caller } from "../service/caller.ts";
import type { PulsarService } from "../service/index.ts";
import { autoTags } from "../tags.ts";
import { PROTOCOL_VERSION, type Registration } from "../types.ts";
import { VERSION } from "../version.ts";

/** Open connections in all; past it, new ones are refused with `too_many_connections`. */
export const MAX_CONNECTIONS = 1024;

// Published pi/OMP extensions that dispatch urgent pushes with deliverAs: "steer"
// but predate capability negotiation. Their session-local inbox tools varied.
const LEGACY_STEERING_VERSIONS = new Set([
	"1.0.0",
	"1.0.1",
	"1.1.0",
	"1.2.0",
	"1.3.0",
	"1.4.0",
	"2.0.0",
	"2.0.1",
	"2.1.0",
	"2.1.1",
]);

/**
 * The local Unix-socket RPC (newline-delimited JSON): the MCP server, the
 * extension and the CLI. Each connection is one Caller. It starts as the
 * operator (a plain terminal CLI) and becomes an agent when it says hello
 * with that agent's registration.
 */
export class SocketTransport {
	private server: Server | null = null;
	private boundInode: number | null = null;
	private sockets = new Set<Socket>();
	private readonly service: PulsarService;
	readonly path: string;

	constructor(service: PulsarService, path: string) {
		this.service = service;
		this.path = path;
	}

	/** Binds the socket. Resolves false when another live daemon already owns it. */
	async listen(): Promise<boolean> {
		// A named pipe (Windows) is no file: probe it, and there is nothing to unlink.
		const pipe = isPipe(this.path);
		const exists =
			pipe ||
			(await access(this.path).then(
				() => true,
				() => false,
			));
		if (exists) {
			const alive = await new Promise<boolean>((resolve) => {
				const probe = connect(this.path);
				probe.once("connect", () => {
					probe.destroy();
					resolve(true);
				});
				probe.once("error", () => resolve(false));
			});
			if (alive) return false;
			if (!pipe) await unlink(this.path).catch(() => {});
		}
		this.server = createServer((socket) => this.accept(socket));
		await new Promise<void>((resolve, reject) => {
			const server = this.server!;
			const onListenErr = (err: Error) => reject(err);
			server.once("error", onListenErr);
			server.listen(this.path, () => {
				server.off("error", onListenErr);
				server.on("error", (err) => {
					daemonLog(`socket server error: ${err.message}`);
				});
				resolve();
			});
		});
		// A pipe's default ACL gives other users read access only, so they
		// can't open it to talk; and a second listener can't take the name.
		if (pipe) return true;
		this.boundInode = await inodeOf(this.path);
		try {
			await chmod(this.path, 0o600);
		} catch (e) {
			// Only this user may talk to the daemon; never serve a socket others can open.
			await this.close();
			throw new Error(
				`could not restrict ${this.path} to this user: ${(e as Error).message}`,
			);
		}
		return true;
	}

	async ownsPath(): Promise<boolean> {
		if (isPipe(this.path)) return this.server !== null;
		return (
			this.boundInode !== null && (await inodeOf(this.path)) === this.boundInode
		);
	}

	/** Closing a Unix server unlinks its path, even if another listener replaced it. */
	async close() {
		const server = this.server;
		if (!server) return;
		if (!(await this.ownsPath())) {
			this.abandon();
			return;
		}
		this.server = null;
		for (const s of this.sockets) s.destroy();
		await new Promise<void>((resolve) => server.close(() => resolve()));
	}

	/**
	 * Lets go without touching the path, which another daemon owns now:
	 * drops every connection and stops keeping the process alive, but does
	 * not close the server (closing a Unix-socket server unlinks its path).
	 * The process is expected to exit.
	 */
	abandon() {
		for (const s of this.sockets) s.destroy();
		this.server?.unref();
		this.server = null;
	}

	get connections() {
		return this.sockets.size;
	}

	private accept(socket: Socket) {
		if (this.sockets.size >= MAX_CONNECTIONS) return this.refuse(socket);
		const closed = new AbortController();
		const caller: Caller = {
			principal: { kind: "terminal" },
			closed: closed.signal,
			emit: (event, data) => {
				if (!caller.nativeWakeOnly || event === "wake")
					writeFrame(socket, { event, data });
			},
			close: (reason) => {
				writeFrame(socket, { event: "closed", data: { reason } });
				socket.destroy();
			},
		};
		this.sockets.add(socket);
		this.service.attach(caller);
		let helloInFlight: Promise<void> | null = null;
		readFrames(socket, (frame) => {
			if ("method" in frame && frame.method === "hello") {
				const p = this.onFrame(socket, caller, frame);
				helloInFlight = p;
				void p.finally(() => {
					if (helloInFlight === p) helloInFlight = null;
				});
				return;
			}
			if (helloInFlight) {
				const gate = helloInFlight;
				void gate.then(() => this.onFrame(socket, caller, frame));
				return;
			}
			void this.onFrame(socket, caller, frame);
		});
		socket.on("error", () => {});
		socket.on("close", () => {
			this.sockets.delete(socket);
			closed.abort();
		});
	}

	/**
	 * Too many connections: answers the first request with a clear error and
	 * closes, so the client fails fast instead of waiting on a dead socket.
	 */
	private refuse(socket: Socket) {
		socket.on("error", () => {});
		const timer = setTimeout(() => socket.destroy(), 2000);
		timer.unref();
		readFrames(socket, (frame) => {
			if (!("method" in frame)) return;
			writeFrame(socket, {
				id: frame.id,
				error: {
					code: "too_many_connections",
					message: `the pulsar daemon has ${MAX_CONNECTIONS} open connections; a client is leaking them (see \`pulsar doctor\`)`,
				},
			});
			socket.end();
		});
		socket.on("close", () => clearTimeout(timer));
	}

	private async onFrame(socket: Socket, caller: Caller, frame: Frame) {
		if (!("method" in frame)) return;
		this.service.touch();
		try {
			if (caller.nativeWakeOnly && frame.method !== "wake_result")
				throw new RpcError(
					"forbidden",
					"This connection only serves native wake requests.",
				);
			const params = (frame.params ?? {}) as Record<string, unknown>;
			const result =
				frame.method === "hello"
					? await this.hello(caller, params)
					: await this.service.handle(caller, frame.method, params);
			writeFrame(socket, { id: frame.id, result });
		} catch (e) {
			const err =
				e instanceof RpcError
					? e
					: new RpcError("internal", (e as Error).message);
			writeFrame(socket, {
				id: frame.id,
				error: { code: err.code, message: err.message },
			});
			// A refused hello leaves the connection with nothing to do; close it so
			// a client that retries on a new connection can't pile up descriptors.
			if (frame.method === "hello") socket.end();
		}
	}

	/**
	 * Decides who this connection is. No registration, or a CLI with no agent
	 * around it: the operator. A CLI run from an agent's shell: that agent,
	 * borrowed. An MCP server or extension: its agent, registered.
	 */
	private async hello(caller: Caller, p: Record<string, unknown>) {
		this.service.authorize(caller.principal, "hello");
		const protocol = Number(p.protocol ?? 0);
		if (protocol > PROTOCOL_VERSION) {
			throw new RpcError(
				"protocol_too_new",
				`client speaks protocol ${protocol}, daemon ${PROTOCOL_VERSION}`,
			);
		}
		let reg = p.registration as Registration | undefined;
		delete caller.legacyPushOnly;
		if (
			reg?.role === "extension" &&
			(reg.harness === "omp" || reg.harness === "pi") &&
			reg.capabilities === undefined &&
			!reg.subagent &&
			!reg.meta?.acp &&
			!reg.sessionId &&
			reg.pid &&
			typeof p.version === "string" &&
			LEGACY_STEERING_VERSIONS.has(p.version)
		) {
			reg = { ...reg, capabilities: ["steer"] };
			if (p.version.startsWith("1.")) caller.legacyPushOnly = true;
		}
		if (reg?.meta?.processStart !== undefined) {
			const meta = { ...reg.meta };
			delete meta.processStart;
			reg = { ...reg, meta };
		}
		if (
			reg?.role === "mcp" &&
			reg.harness === "unknown" &&
			!reg.pid &&
			reg.cwd &&
			legacyMcpGeneration(reg.meta?.gen)
		) {
			const table = await freshProcessSnapshot();
			const pid =
				table && (await antigravityMcpHost(reg.meta?.gen, reg.cwd, table));
			if (pid) {
				const detected = await antigravityProcess(pid);
				if (detected.cwd === reg.cwd) {
					reg = {
						...reg,
						harness: "antigravity",
						pid,
						sessionId: detected.sessionId,
						tags: [
							...(reg.tags ?? []).filter((tag) => !tag.startsWith("harness:")),
							"harness:antigravity",
						],
					};
				}
			}
		} else if (
			reg?.role === "mcp" &&
			reg.harness === "antigravity" &&
			reg.meta?.acp !== "1" &&
			reg.pid &&
			!reg.sessionId
		) {
			// An already-running MCP client may reconnect with only its host PID.
			const detected = await antigravityProcess(reg.pid);
			if (detected.sessionId && detected.cwd === reg.cwd)
				reg = { ...reg, sessionId: detected.sessionId };
		}
		if (
			reg?.harness === "antigravity" &&
			reg.role === "mcp" &&
			reg.meta?.acp !== "1" &&
			reg.pid &&
			(!reg.sessionId || reg.sessionId === `pid:${reg.pid}`)
		) {
			const birth = await processStart(reg.pid);
			if (birth) reg = { ...reg, meta: { ...reg.meta, processStart: birth } };
		}
		if (
			reg?.harness === "omp" &&
			reg.pid &&
			reg.meta?.acp !== "1" &&
			(reg.role === "mcp" || reg.role === "cli") &&
			process.platform !== "win32"
		) {
			// A shared-worker client reconnects with its old PID after daemon
			// restarts. Inspect only that PID, even when a full scan is unavailable.
			const processArgs = await exec(
				"ps",
				["-ww", "-p", String(reg.pid), "-o", "args="],
				{ lane: "user" },
			);
			if (!processArgs.ok || !processArgs.stdout.trim())
				throw new RpcError(
					"unavailable",
					"Cannot verify the OMP process; retry when its session is available.",
				);
			if (ompWorkerKind(processArgs.stdout))
				throw new RpcError(
					"unsupported",
					"An OMP worker has no session identity. Use the local pulsar_ tools from the OMP extension.",
				);
		}
		if (reg?.role === "wake") {
			caller.nativeWakeOnly = true;
			const verify = driverFor(reg.harness)?.verifyWakeHost;
			if (
				!verify ||
				typeof reg.sessionId !== "string" ||
				!reg.sessionId ||
				!Number.isSafeInteger(reg.pid) ||
				!reg.pid ||
				reg.pid < 2 ||
				reg.subagent ||
				reg.meta?.acp ||
				this.service.registry.get(
					this.service.registry.agentId(reg.harness, reg.sessionId, reg.pid),
				)?.meta.acp === "1"
			)
				throw new RpcError(
					"forbidden",
					"Native wake requires an attached conversation.",
				);
			if (reg.meta?.nativeRootSessionId !== undefined) {
				this.service.setRole(caller, "wake");
				const child = await this.service.bindAntigravityChildWake(caller, reg);
				return {
					version: VERSION,
					protocol: PROTOCOL_VERSION,
					nativeWake: true,
					agent: this.service.publicAgent(child),
				};
			}
			const host = await verify(reg.pid, reg.sessionId);
			if (!host)
				throw new RpcError(
					"forbidden",
					"The CLI is no longer running this conversation.",
				);
			const git = await gitInfoAsync(host.cwd, { lane: "user" });
			reg = {
				role: "wake",
				capabilities: reg.capabilities?.includes("wake-children")
					? ["wake-children"]
					: [],
				harness: reg.harness,
				sessionId: reg.sessionId,
				pid: reg.pid,
				cwd: host.cwd,
				project: git.project,
				branch: git.branch,
				tags: autoTags(reg.harness, git),
			};
		}
		if (caller.closed.aborted)
			throw new RpcError("closed", "Connection closed during identification");
		this.service.setRole(caller, reg?.role ?? "cli");
		// One live MCP connection owns a session id; a second claimant (two Codex
		// threads in one app-server) is told to pick another thread.
		if (reg) this.service.checkClaim(caller, reg);
		const none = {
			version: VERSION,
			protocol: PROTOCOL_VERSION,
			agent: null,
			ompChildMessaging: true,
		};
		if (!reg) {
			const probe = p.nativeHookIdle as
				| {
						pid?: number;
						sessionId?: string;
						startsTurn?: boolean;
						preTool?: boolean;
						status?: string;
				  }
				| undefined;
			if (
				probe &&
				caller.principal.kind === "terminal" &&
				Number.isSafeInteger(probe.pid) &&
				typeof probe.sessionId === "string"
			) {
				if (probe.preTool === true) {
					const direct = this.service.registry.get(
						`antigravity:${probe.sessionId}`,
					);
					if (
						direct &&
						direct.sessionId === probe.sessionId &&
						direct.pid === probe.pid &&
						direct.status !== "gone" &&
						!direct.meta.subagentOf &&
						direct.meta.acp !== "1"
					) {
						return {
							...none,
							nativeHookIdle: !this.service.interrupts.hooks.has(direct.id),
						};
					}
					const parent = this.service.registry
						.all()
						.find(
							(a) =>
								a.harness === "antigravity" &&
								a.pid === probe.pid &&
								a.status !== "gone" &&
								!a.meta.subagentOf &&
								a.meta.acp !== "1",
						);
					return {
						...none,
						nativeHookIdle: parent
							? !this.service.interrupts.hooks.has(
									`${parent.id}/sub:${probe.sessionId}`,
								)
							: false,
					};
				}
				const root = this.service.registry.get(
					`antigravity:${probe.sessionId}`,
				);
				// This shortcut can only return an empty invocation. Delivery and hook
				// registration always use verified native process and presence evidence.
				return {
					...none,
					nativeHookIdle:
						!!root &&
						root.sessionId === probe.sessionId &&
						root.pid === probe.pid &&
						root.status !== "gone" &&
						!root.meta.subagentOf &&
						root.meta.acp !== "1" &&
						this.service.registry.hasNativeHook(root) &&
						!this.service.registry.needsNativeTurnStatus(root, probe.status) &&
						!this.service.interrupts.hooks.has(root.id) &&
						this.service.router.canSkipNativeHook(
							root.id,
							probe.startsTurn === true,
						),
				};
			}
			return none;
		}
		if (reg.subagent !== undefined) {
			const agent = await this.service.registerOmpChild(caller, reg);
			return {
				...none,
				agent: this.service.publicAgent(agent),
				unread: this.service.unreadFor(agent),
			};
		}
		const child = await this.service.bindNativeChild(caller, reg);
		if (child)
			return {
				...none,
				agent: this.service.publicAgent(child),
				unread: this.service.unreadFor(child),
			};
		if (reg.role === "cli") {
			// `pulsar send` run by an agent's shell speaks as that agent, never as the operator.
			if (
				reg.harness === "cli" ||
				reg.harness === "unknown" ||
				(!reg.sessionId && !reg.pid)
			)
				return none;
			const agent = this.service.borrowAgent(caller, reg);
			return {
				version: VERSION,
				protocol: PROTOCOL_VERSION,
				agent: this.service.publicAgent(agent),
				unread: this.service.unreadFor(agent),
			};
		}
		if (reg.role === "wake") this.service.checkClaim(caller, reg);
		const agent = this.service.registerAgent(caller, reg);
		return {
			version: VERSION,
			protocol: PROTOCOL_VERSION,
			agent: this.service.publicAgent(agent),
			unread: this.service.unreadFor(agent),
			...(reg.role === "wake" ? { nativeWake: true } : {}),
		};
	}
}
