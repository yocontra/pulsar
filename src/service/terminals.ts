import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { type FSWatcher, watch } from "node:fs";
import { mkdtemp, open, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { StringDecoder } from "node:string_decoder";
import type {
	TerminalMode,
	TerminalOpenParams,
	TerminalSessionInfo,
} from "../http/wire.ts";
import { daemonLog } from "../log.ts";
import { RpcError } from "../rpc.ts";
import {
	capture,
	killSession,
	newSession,
	paneOf,
	panePid,
	pipePaneStart,
	pipePaneStop,
	resizePane,
	sendRawBytes,
	type TmuxOptions,
} from "../tmux.ts";
import type { Agent } from "../types.ts";
import type { VerifiedUser } from "./acting.ts";
import { type RemoteTerminals, splitAddress } from "./pool.ts";

const DEFAULT_MAX_SESSIONS = 12;
const DEFAULT_IDLE_TTL_MS = 30 * 60_000;
const DEFAULT_SCROLLBACK_BYTES = 256 * 1024;
const MAX_INPUT_BYTES = 16 * 1024;
const DEFAULT_COLS = 100;
const DEFAULT_ROWS = 28;
const SSE_PING_MS = 20_000;

export interface TerminalManagerOptions {
	tmux?: TmuxOptions;
	useTmux?: boolean;
	maxSessions?: number;
	idleTtlMs?: number;
	maxScrollbackBytes?: number;
}

export interface TerminalPollResult {
	terminal: TerminalSessionInfo;
	chunk: string;
	cursor: number;
	alive: boolean;
	exitCode: number | null;
}

type Subscriber = (event: {
	type: "data" | "exit";
	chunk?: string;
	exitCode?: number | null;
}) => void;

interface ManagedTerminal {
	id: string;
	ownerLogin: string;
	agentId: string;
	agentName: string;
	machine: string;
	cwd: string | null;
	mode: TerminalMode;
	tmuxPane: string | null;
	tmuxSession: string | null;
	ownsTmuxSession: boolean;
	cols: number;
	rows: number;
	createdAt: number;
	lastActivityAt: number;
	alive: boolean;
	exitCode: number | null;
	buffer: string;
	totalChars: number;
	subscribers: Set<Subscriber>;
	child?: ChildProcessWithoutNullStreams;
	tempDir?: string;
	logPath?: string;
	logOffset: number;
	readingLog: boolean;
	watcher?: FSWatcher;
	pollTimer?: ReturnType<typeof setInterval>;
	closeInternal: (exitCode?: number | null) => Promise<void>;
}

function clampCols(n: unknown): number {
	if (typeof n !== "number" || !Number.isFinite(n)) return DEFAULT_COLS;
	return Math.max(20, Math.min(400, Math.floor(n)));
}

function clampRows(n: unknown): number {
	if (typeof n !== "number" || !Number.isFinite(n)) return DEFAULT_ROWS;
	return Math.max(5, Math.min(150, Math.floor(n)));
}

function defaultShell(): string {
	if (process.platform === "win32") return process.env.ComSpec || "cmd.exe";
	return process.env.SHELL || "/bin/sh";
}

function toPublic(s: ManagedTerminal): TerminalSessionInfo {
	return {
		id: s.id,
		agentId: s.agentId,
		agentName: s.agentName,
		machine: s.machine,
		cwd: s.cwd,
		mode: s.mode,
		tmuxPane: s.tmuxPane,
		cols: s.cols,
		rows: s.rows,
		createdAt: s.createdAt,
		alive: s.alive,
		exitCode: s.exitCode,
	};
}

/**
 * Daemon-owned PTY / tmux terminal sessions streamed over HTTP SSE and typed
 * over HTTP POST, with transparent tailnet federation via `RemoteTerminals`.
 */
export class TerminalManager {
	private readonly sessions = new Map<string, ManagedTerminal>();
	private readonly maxSessions: number;
	private readonly idleTtlMs: number;
	private readonly maxScrollbackBytes: number;
	private readonly tmuxOpts?: TmuxOptions;
	private readonly useTmux: boolean;
	private gcTimer: ReturnType<typeof setInterval> | null = null;
	remote: RemoteTerminals | null = null;

	constructor(opts: TerminalManagerOptions = {}) {
		this.tmuxOpts = opts.tmux;
		this.useTmux = opts.useTmux ?? true;
		this.maxSessions = opts.maxSessions ?? DEFAULT_MAX_SESSIONS;
		this.idleTtlMs = opts.idleTtlMs ?? DEFAULT_IDLE_TTL_MS;
		this.maxScrollbackBytes =
			opts.maxScrollbackBytes ?? DEFAULT_SCROLLBACK_BYTES;
	}

	private ensureGc() {
		if (this.gcTimer) return;
		this.gcTimer = setInterval(() => {
			const cutoff = Date.now() - this.idleTtlMs;
			for (const s of [...this.sessions.values()]) {
				if (s.lastActivityAt < cutoff && s.subscribers.size === 0) {
					void this.disposeSession(s.id, null);
				}
			}
			if (this.sessions.size === 0 && this.gcTimer) {
				clearInterval(this.gcTimer);
				this.gcTimer = null;
			}
		}, 60_000);
		this.gcTimer.unref?.();
	}

	private appendChunk(s: ManagedTerminal, chunk: string) {
		if (!chunk) return;
		s.lastActivityAt = Date.now();
		s.totalChars += chunk.length;
		s.buffer += chunk;
		if (s.buffer.length > this.maxScrollbackBytes) {
			s.buffer = s.buffer.slice(-this.maxScrollbackBytes);
		}
		for (const sub of s.subscribers) {
			try {
				sub({ type: "data", chunk });
			} catch {}
		}
	}

	private markExit(s: ManagedTerminal, exitCode: number | null) {
		if (!s.alive) return;
		s.alive = false;
		s.exitCode = exitCode;
		if (s.pollTimer) {
			clearInterval(s.pollTimer);
			s.pollTimer = undefined;
		}
		if (s.watcher) {
			s.watcher.close();
			s.watcher = undefined;
		}
		if (s.tempDir) {
			const dir = s.tempDir;
			s.tempDir = undefined;
			void rm(dir, { recursive: true, force: true }).catch(() => {});
		}
		for (const sub of s.subscribers) {
			try {
				sub({ type: "exit", exitCode });
			} catch {}
		}
	}

	private getOwned(termId: string, ownerLogin: string): ManagedTerminal {
		const s = this.sessions.get(termId);
		if (!s) throw new RpcError("not_found", `No terminal session "${termId}".`);
		if (s.ownerLogin !== ownerLogin)
			throw new RpcError(
				"forbidden",
				"This terminal belongs to a different operator.",
			);
		return s;
	}

	private async disposeSession(
		termId: string,
		exitCode: number | null = null,
	): Promise<void> {
		const s = this.sessions.get(termId);
		if (!s) return;
		this.sessions.delete(termId);
		this.markExit(s, exitCode);
		try {
			await s.closeInternal(exitCode);
		} catch {}
	}

	async open(
		user: VerifiedUser,
		agent: Agent,
		params: TerminalOpenParams = {},
	): Promise<TerminalSessionInfo> {
		const aliveCount = [...this.sessions.values()].filter(
			(x) => x.alive,
		).length;
		if (aliveCount >= this.maxSessions) {
			throw new RpcError(
				"bad_request",
				`Maximum concurrent terminals (${this.maxSessions}) reached. Close an existing terminal first.`,
			);
		}

		const cols = clampCols(params.cols);
		const rows = clampRows(params.rows);
		const pane = this.useTmux ? await paneOf(agent, this.tmuxOpts) : null;
		let mode: TerminalMode;
		if (params.mode === "attach") {
			if (!pane) {
				throw new RpcError(
					"failed_precondition",
					"Agent is not running in a tmux pane; open a workspace shell instead.",
				);
			}
			mode = "attach";
		} else if (params.mode === "shell") {
			if (!agent.cwd) {
				throw new RpcError(
					"failed_precondition",
					"Agent has no working directory.",
				);
			}
			mode = "shell";
		} else {
			if (pane) mode = "attach";
			else if (agent.cwd) mode = "shell";
			else {
				throw new RpcError(
					"failed_precondition",
					"Agent has neither a tmux pane nor a working directory.",
				);
			}
		}

		const id = `term_${randomUUID().slice(0, 12)}`;
		const now = Date.now();
		const session: ManagedTerminal = {
			id,
			ownerLogin: user.login,
			agentId: agent.id,
			agentName: agent.name,
			machine: agent.machine ?? "",
			cwd: agent.cwd ?? null,
			mode,
			tmuxPane: mode === "attach" ? pane : null,
			tmuxSession: null,
			ownsTmuxSession: false,
			cols,
			rows,
			createdAt: now,
			lastActivityAt: now,
			alive: true,
			exitCode: null,
			buffer: "",
			totalChars: 0,
			subscribers: new Set(),
			logOffset: 0,
			readingLog: false,
			closeInternal: async () => {},
		};

		if (mode === "attach" && pane) {
			await this.startTmuxPipe(session, pane, false);
		} else {
			const cwd = agent.cwd!;
			let startedTmux = false;
			if (this.useTmux) {
				const tmuxName = `pulsar-term-${id.slice(5)}`;
				const created = await newSession(tmuxName, cwd, [defaultShell()], {
					...this.tmuxOpts,
					width: cols,
					height: rows,
				});
				if (created.ok) {
					session.tmuxPane = created.pane;
					session.tmuxSession = tmuxName;
					session.ownsTmuxSession = true;
					await this.startTmuxPipe(session, created.pane, true);
					startedTmux = true;
				}
			}
			if (!startedTmux) {
				this.startChildShell(session, cwd);
			}
		}

		this.sessions.set(id, session);
		this.ensureGc();
		return toPublic(session);
	}

	private async startTmuxPipe(
		s: ManagedTerminal,
		pane: string,
		ownsSession: boolean,
	) {
		const initial = await capture(pane, {
			...this.tmuxOpts,
			lines: 400,
			ansi: true,
		});
		if (initial === null) {
			throw new RpcError("gone", "Target tmux pane is no longer running.");
		}
		if (initial) {
			const normalized = initial.replace(/\r?\n/g, "\r\n");
			s.buffer = normalized.slice(-this.maxScrollbackBytes);
			s.totalChars = s.buffer.length;
		}
		const dir = await mkdtemp(join(tmpdir(), "pulsar-term-"));
		const logPath = join(dir, "pty.log");
		await writeFile(logPath, "", { mode: 0o600 });
		s.tempDir = dir;
		s.logPath = logPath;
		s.logOffset = 0;

		const piped = await pipePaneStart(pane, logPath, this.tmuxOpts);
		if (!piped.ok) {
			await rm(dir, { recursive: true, force: true });
			if (ownsSession && s.tmuxSession) {
				await killSession(s.tmuxSession, this.tmuxOpts);
			}
			throw new RpcError(
				"unreachable",
				`Could not stream pane: ${piped.error}`,
			);
		}

		let aliveTicks = 0;
		const logDecoder = new StringDecoder("utf8");
		const flush = async () => {
			if (s.readingLog || !s.alive || !s.logPath) return;
			s.readingLog = true;
			try {
				const st = await stat(s.logPath).catch(() => null);
				if (st && st.size > s.logOffset) {
					const fh = await open(s.logPath, "r");
					try {
						const toRead = Math.min(st.size - s.logOffset, 64 * 1024);
						const buf = Buffer.allocUnsafe(toRead);
						const { bytesRead } = await fh.read(buf, 0, toRead, s.logOffset);
						if (bytesRead > 0) {
							s.logOffset += bytesRead;
							this.appendChunk(s, logDecoder.write(buf.subarray(0, bytesRead)));
						}
					} finally {
						await fh.close();
					}
				} else {
					aliveTicks += 1;
					if (aliveTicks % 8 === 0) {
						const pid = await panePid(pane, this.tmuxOpts);
						if (!pid) this.markExit(s, 0);
					}
				}
			} catch {
			} finally {
				s.readingLog = false;
			}
		};

		try {
			s.watcher = watch(dir, () => void flush());
			s.watcher.on("error", (err) => {
				daemonLog(`terminal watcher error: ${String(err)}`);
			});
		} catch {}
		s.pollTimer = setInterval(() => void flush(), 120);
		s.pollTimer.unref?.();

		s.closeInternal = async () => {
			if (s.pollTimer) {
				clearInterval(s.pollTimer);
				s.pollTimer = undefined;
			}
			if (s.watcher) {
				s.watcher.close();
				s.watcher = undefined;
			}
			await pipePaneStop(pane, this.tmuxOpts).catch(() => {});
			if (ownsSession && s.tmuxSession) {
				await killSession(s.tmuxSession, this.tmuxOpts).catch(() => {});
			}
			if (s.tempDir) {
				const d = s.tempDir;
				s.tempDir = undefined;
				await rm(d, { recursive: true, force: true }).catch(() => {});
			}
		};
	}

	private startChildShell(s: ManagedTerminal, cwd: string) {
		const shell = defaultShell();
		const child = spawn(shell, [], {
			cwd,
			env: {
				...process.env,
				TERM: "xterm-256color",
				COLORTERM: "truecolor",
			},
			stdio: ["pipe", "pipe", "pipe"],
		});
		s.child = child;
		this.appendChunk(s, `\x1b[32mpulsar\x1b[0m shell (${cwd})\r\n`);

		const makeOnBytes = () => {
			const decoder = new StringDecoder("utf8");
			return (chunk: Buffer) => {
				const text = decoder.write(chunk).replace(/\r?\n/g, "\r\n");
				this.appendChunk(s, text);
			};
		};
		child.stdout.on("data", makeOnBytes());
		child.stderr.on("data", makeOnBytes());
		child.on("close", (code) => {
			this.markExit(s, code ?? 0);
		});
		child.on("error", (err) => {
			this.appendChunk(s, `\r\n\x1b[31m[${err.message}]\x1b[0m\r\n`);
			this.markExit(s, 1);
		});

		s.closeInternal = async () => {
			if (!child.killed && child.exitCode === null) {
				child.kill("SIGTERM");
				await new Promise<void>((resolve) => {
					const t = setTimeout(() => {
						if (child.exitCode === null) child.kill("SIGKILL");
						resolve();
					}, 300);
					t.unref?.();
					child.once("close", () => {
						clearTimeout(t);
						resolve();
					});
				});
			}
		};
	}

	async list(ownerLogin: string): Promise<TerminalSessionInfo[]> {
		const local = [...this.sessions.values()]
			.filter((s) => s.ownerLogin === ownerLogin)
			.map(toPublic);
		if (!this.remote) return local;
		const remoteList = await this.remote.list(ownerLogin).catch(() => []);
		return [...local, ...remoteList];
	}

	info(termId: string, ownerLogin: string): TerminalSessionInfo {
		return toPublic(this.getOwned(termId, ownerLogin));
	}

	pollLocal(
		termId: string,
		cursor: number,
		ownerLogin: string,
	): TerminalPollResult {
		const s = this.getOwned(termId, ownerLogin);
		const baseOffset = s.totalChars - s.buffer.length;
		const chunk =
			cursor <= baseOffset ? s.buffer : s.buffer.slice(cursor - baseOffset);
		return {
			terminal: toPublic(s),
			chunk,
			cursor: s.totalChars,
			alive: s.alive,
			exitCode: s.exitCode,
		};
	}

	async write(termId: string, ownerLogin: string, data: string): Promise<void> {
		if (Buffer.byteLength(data, "utf8") > MAX_INPUT_BYTES) {
			throw new RpcError("too_large", "Terminal input exceeds 16 KB limit.");
		}
		const addr = splitAddress(termId);
		if (addr && this.remote) {
			await this.remote.write(addr.machineId, addr.localId, data, ownerLogin);
			return;
		}
		const s = this.getOwned(termId, ownerLogin);
		if (!s.alive) {
			throw new RpcError("gone", "Terminal session has already exited.");
		}
		s.lastActivityAt = Date.now();
		if (s.tmuxPane) {
			const res = await sendRawBytes(s.tmuxPane, data, this.tmuxOpts);
			if (!res.ok) {
				this.markExit(s, 1);
				throw new RpcError("gone", res.error);
			}
			return;
		}
		if (s.child?.stdin.writable) {
			// Normalize CR -> LF for piped shell mode (Enter key from terminal UI sends \r).
			const normalized = data === "\r" ? "\n" : data.replaceAll("\r", "\n");
			s.child.stdin.write(normalized);
			if (normalized === "\x03") s.child.kill("SIGINT");
			return;
		}
		throw new RpcError("gone", "Terminal input stream is closed.");
	}

	async resize(
		termId: string,
		ownerLogin: string,
		cols: number,
		rows: number,
	): Promise<void> {
		const c = clampCols(cols);
		const r = clampRows(rows);
		const addr = splitAddress(termId);
		if (addr && this.remote) {
			await this.remote.resize(addr.machineId, addr.localId, c, r, ownerLogin);
			return;
		}
		const s = this.getOwned(termId, ownerLogin);
		s.cols = c;
		s.rows = r;
		s.lastActivityAt = Date.now();
		if (s.tmuxPane && s.alive) {
			await resizePane(s.tmuxPane, c, r, this.tmuxOpts);
		}
	}

	async close(termId: string, ownerLogin: string): Promise<void> {
		const addr = splitAddress(termId);
		if (addr && this.remote) {
			await this.remote.close(addr.machineId, addr.localId, ownerLogin);
			return;
		}
		const s = this.getOwned(termId, ownerLogin);
		await this.disposeSession(s.id, s.exitCode ?? 0);
	}

	subscribe(
		termId: string,
		ownerLogin: string,
		signal?: AbortSignal,
	): ReadableStream<Uint8Array> {
		const addr = splitAddress(termId);
		if (addr) {
			if (!this.remote) {
				throw new RpcError("unreachable", "Federation is not connected.");
			}
			return this.subscribeRemote(
				addr.machineId,
				addr.localId,
				ownerLogin,
				signal,
			);
		}
		const s = this.getOwned(termId, ownerLogin);
		const enc = new TextEncoder();
		let sub: Subscriber | null = null;
		let ping: ReturnType<typeof setInterval> | null = null;

		const cleanup = () => {
			if (sub) {
				s.subscribers.delete(sub);
				sub = null;
			}
			if (ping) {
				clearInterval(ping);
				ping = null;
			}
		};

		return new ReadableStream<Uint8Array>({
			start: (controller) => {
				const frame = (event: string, payload: unknown) => {
					try {
						controller.enqueue(
							enc.encode(
								`event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`,
							),
						);
					} catch {
						cleanup();
					}
				};
				frame("ready", {
					terminal: toPublic(s),
					snapshot: s.buffer,
				});
				if (!s.alive) {
					frame("exit", { exitCode: s.exitCode });
					cleanup();
					try {
						controller.close();
					} catch {}
					return;
				}
				sub = (ev) => {
					if (ev.type === "data") {
						frame("data", { chunk: ev.chunk ?? "" });
					} else {
						frame("exit", { exitCode: ev.exitCode ?? null });
						cleanup();
						try {
							controller.close();
						} catch {}
					}
				};
				s.subscribers.add(sub);
				ping = setInterval(() => {
					try {
						controller.enqueue(enc.encode(": ping\n\n"));
					} catch {
						cleanup();
					}
				}, SSE_PING_MS);
				ping.unref?.();
				signal?.addEventListener("abort", cleanup, { once: true });
			},
			cancel: cleanup,
		});
	}

	private subscribeRemote(
		machineId: string,
		localId: string,
		ownerLogin: string,
		signal?: AbortSignal,
	): ReadableStream<Uint8Array> {
		const remote = this.remote!;
		const enc = new TextEncoder();
		let closed = false;
		let timer: ReturnType<typeof setInterval> | null = null;
		let cursor = 0;

		const stop = () => {
			closed = true;
			if (timer) {
				clearInterval(timer);
				timer = null;
			}
		};

		return new ReadableStream<Uint8Array>({
			start: async (controller) => {
				const frame = (event: string, payload: unknown) => {
					if (closed) return;
					try {
						controller.enqueue(
							enc.encode(
								`event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`,
							),
						);
					} catch {
						stop();
					}
				};
				try {
					const first = await remote.poll(machineId, localId, 0, ownerLogin);
					cursor = first.cursor;
					frame("ready", {
						terminal: {
							...first.terminal,
							id: `${machineId}/${first.terminal.id}`,
						},
						snapshot: first.chunk,
					});
					if (!first.alive) {
						frame("exit", { exitCode: first.exitCode });
						const wasClosed = closed;
						stop();
						if (!wasClosed) {
							try {
								controller.close();
							} catch {}
						}
						return;
					}
				} catch (err) {
					frame("exit", {
						exitCode: 1,
						error: err instanceof Error ? err.message : String(err),
					});
					const wasClosed = closed;
					stop();
					if (!wasClosed) {
						try {
							controller.close();
						} catch {}
					}
					return;
				}

				let polling = false;
				timer = setInterval(() => {
					if (closed || polling) return;
					polling = true;
					void remote
						.poll(machineId, localId, cursor, ownerLogin)
						.then((res) => {
							cursor = res.cursor;
							if (res.chunk) frame("data", { chunk: res.chunk });
							if (!res.alive) {
								frame("exit", { exitCode: res.exitCode });
								stop();
								try {
									controller.close();
								} catch {}
							}
						})
						.catch(() => {
							frame("exit", { exitCode: 1 });
							stop();
							try {
								controller.close();
							} catch {}
						})
						.finally(() => {
							polling = false;
						});
				}, 150);
				timer.unref?.();
				signal?.addEventListener("abort", stop, { once: true });
			},
			cancel: stop,
		});
	}

	async stop(): Promise<void> {
		if (this.gcTimer) {
			clearInterval(this.gcTimer);
			this.gcTimer = null;
		}
		await Promise.all(
			[...this.sessions.keys()].map((id) => this.disposeSession(id, null)),
		);
	}
}
