import { randomUUID } from "node:crypto";
import { type FSWatcher, watch } from "node:fs";
import { mkdtemp, open, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { paneOf } from "../harnesses/pane.ts";
import type {
	TerminalMode,
	TerminalOpenParams,
	TerminalSessionInfo,
} from "../http/wire.ts";
import {
	ItermError,
	type ItermHost,
	type ItermRef,
	itermHost,
} from "../iterm.ts";
import { daemonLog } from "../log.ts";
import { fail } from "../rpc.ts";
import {
	capture,
	paneContainsPid,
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
import { type PtyHandle, spawnPtyShell } from "./pty.ts";
import { clampInt } from "./util.ts";

const DEFAULT_MAX_SESSIONS = 12;
const DEFAULT_IDLE_TTL_MS = 30 * 60_000;
const DEFAULT_ORPHAN_GRACE_MS = 60_000;
const DEFAULT_SCROLLBACK_BYTES = 256 * 1024;
const DEFAULT_MAX_LOG_BYTES = 4 * 1024 * 1024;
const MAX_INPUT_BYTES = 16 * 1024;
const DEFAULT_COLS = 100;
const DEFAULT_ROWS = 28;
const SSE_PING_MS = 20_000;

export interface TerminalManagerOptions {
	tmux?: TmuxOptions;
	useTmux?: boolean;
	/** Opens sessions that run in iTerm2 outside tmux. Null turns it off. */
	iterm?: ItermHost | null;
	maxSessions?: number;
	idleTtlMs?: number;
	/** How long an attach terminal lives after its last stream goes away. */
	orphanGraceMs?: number;
	maxScrollbackBytes?: number;
	maxLogBytes?: number;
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
	lastPoll?: number;
	expectedPid?: number;
	tmuxRootPid?: number;
	id: string;
	ownerLogin: string;
	agentId: string;
	agentName: string;
	machine: string;
	cwd: string | null;
	mode: TerminalMode;
	tmuxPane: string | null;
	iterm?: ItermRef;
	redraw?: () => void;
	cols: number;
	rows: number;
	createdAt: number;
	lastActivityAt: number;
	alive: boolean;
	exitCode: number | null;
	buffer: string;
	totalChars: number;
	subscribers: Set<Subscriber>;
	pty?: PtyHandle;
	readingLog: boolean;
	pollTimer?: ReturnType<typeof setInterval>;
	orphanTimer?: ReturnType<typeof setTimeout>;
	closeInternal: (exitCode?: number | null) => Promise<void>;
}

// One tmux pipe per pane: tmux keeps a single pipe for a pane, so all attach
// terminals on the pane read the same log.
interface PanePipe {
	pane: string;
	sessions: Set<ManagedTerminal>;
	ready: Promise<void>;
	started: boolean;
	tempDir?: string;
	logPath?: string;
	logOffset: number;
	reading: boolean;
	watcher?: FSWatcher;
	pollTimer?: ReturnType<typeof setInterval>;
}

function defaultShell(): string {
	return process.platform === "win32"
		? process.env.ComSpec || "cmd.exe"
		: process.env.SHELL || "/bin/sh";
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

function cleanupMedia(s: {
	pollTimer?: ReturnType<typeof setInterval>;
	watcher?: FSWatcher;
	tempDir?: string;
}) {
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
}

export class TerminalManager {
	private readonly sessions = new Map<string, ManagedTerminal>();
	private readonly pipes = new Map<string, PanePipe>();
	private readonly pipeStops = new Map<string, Promise<unknown>>();
	private readonly maxSessions: number;
	private readonly idleTtlMs: number;
	private readonly orphanGraceMs: number;
	private readonly maxScrollbackBytes: number;
	private readonly maxLogBytes: number;
	private readonly tmuxOpts?: TmuxOptions;
	private readonly iterm: ItermHost | null;
	private readonly useTmux: boolean;
	private gcTimer: ReturnType<typeof setInterval> | null = null;
	remote: RemoteTerminals | null = null;

	constructor(opts: TerminalManagerOptions = {}) {
		this.tmuxOpts = opts.tmux;
		this.iterm =
			opts.iterm !== undefined
				? opts.iterm
				: process.platform === "darwin" &&
						opts.useTmux !== false &&
						process.env.PULSAR_NO_ITERM !== "1"
					? itermHost()
					: null;
		this.useTmux = opts.useTmux ?? true;
		this.maxSessions = opts.maxSessions ?? DEFAULT_MAX_SESSIONS;
		this.idleTtlMs = opts.idleTtlMs ?? DEFAULT_IDLE_TTL_MS;
		this.orphanGraceMs = opts.orphanGraceMs ?? DEFAULT_ORPHAN_GRACE_MS;
		this.maxScrollbackBytes =
			opts.maxScrollbackBytes ?? DEFAULT_SCROLLBACK_BYTES;
		this.maxLogBytes = opts.maxLogBytes ?? DEFAULT_MAX_LOG_BYTES;
	}

	private ensureGc() {
		if (this.gcTimer) return;
		this.gcTimer = setInterval(() => {
			this.sweepIdle();
			if (this.sessions.size === 0 && this.gcTimer) {
				clearInterval(this.gcTimer);
				this.gcTimer = null;
			}
		}, 60_000);
		this.gcTimer.unref?.();
	}

	sweepIdle() {
		const cutoff = Date.now() - this.idleTtlMs;
		for (const s of [...this.sessions.values()]) {
			if (s.lastActivityAt < cutoff && s.subscribers.size === 0) {
				void this.disposeSession(s.id, null);
			}
		}
	}

	// Only the client moves `lastActivityAt`. Pane output does not, or an
	// abandoned terminal on a busy pane is never collected.
	private touch(s: ManagedTerminal) {
		s.lastActivityAt = Date.now();
		clearTimeout(s.orphanTimer);
		s.orphanTimer = undefined;
	}

	private streamLeft(s: ManagedTerminal) {
		this.touch(s);
		if (s.mode !== "attach" || s.subscribers.size || this.orphanGraceMs <= 0)
			return;
		s.orphanTimer = setTimeout(() => {
			if (this.sessions.get(s.id) === s && s.subscribers.size === 0)
				void this.disposeSession(s.id, null);
		}, this.orphanGraceMs);
		s.orphanTimer.unref?.();
	}

	private appendChunk(s: ManagedTerminal, chunk: string) {
		if (!chunk) return;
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
		cleanupMedia(s);
		for (const sub of s.subscribers) {
			try {
				sub({ type: "exit", exitCode });
			} catch {}
		}
	}

	private getOwned(termId: string, ownerLogin: string): ManagedTerminal {
		const s = this.sessions.get(termId);
		if (!s) fail("not_found", `No terminal session "${termId}".`);
		if (s.ownerLogin !== ownerLogin)
			fail("forbidden", "This terminal belongs to a different operator.");
		return s;
	}

	private async disposeSession(
		termId: string,
		exitCode: number | null = null,
	): Promise<void> {
		const s = this.sessions.get(termId);
		if (!s) return;
		this.sessions.delete(termId);
		clearTimeout(s.orphanTimer);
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
		if (aliveCount >= this.maxSessions)
			fail(
				"bad_request",
				`Maximum concurrent terminals (${this.maxSessions}) reached. Close an existing terminal first.`,
			);
		const cols = clampInt(params.cols, DEFAULT_COLS, 20, 400);
		const rows = clampInt(params.rows, DEFAULT_ROWS, 5, 150);
		const pane = this.useTmux ? await paneOf(agent, this.tmuxOpts) : null;
		const iterm =
			pane || params.mode === "shell" ? null : await this.findIterm(agent);
		let tmuxRootPid: number | undefined;
		if (params.expectedPid !== undefined && agent.pid !== params.expectedPid)
			fail(
				"failed_precondition",
				"The agent does not run in that terminal anymore. Open the agent again, then retry.",
			);
		if (params.expectedPid !== undefined && pane) {
			const rootPid =
				params.mode === "attach" &&
				pane &&
				agent.status !== "gone" &&
				agent.pid === params.expectedPid
					? await paneContainsPid(pane, params.expectedPid, this.tmuxOpts)
					: null;
			if (!rootPid)
				fail(
					"failed_precondition",
					pane && agent.pid === params.expectedPid && agent.status !== "gone"
						? "The agent's tmux pane cannot take input now. It can be in scroll (copy) mode, synchronized with other panes, or closed. Leave that mode, then retry."
						: "The agent does not run in that terminal anymore. Open the agent again, then retry.",
				);
			tmuxRootPid = rootPid;
		}
		let mode: TerminalMode;
		if (params.mode === "attach") {
			if (!pane && !iterm)
				fail(
					"failed_precondition",
					"Pulsar can't open this session's terminal. It can open sessions in tmux, and in iTerm2 on a Mac. The chat shows the same session.",
				);
			mode = "attach";
		} else if (params.mode === "shell") {
			if (!agent.cwd)
				fail(
					"failed_precondition",
					"This agent has no folder to open a shell in.",
				);
			mode = "shell";
		} else {
			if (pane || iterm) mode = "attach";
			else if (agent.cwd) mode = "shell";
			else
				fail(
					"failed_precondition",
					"Agent has neither a tmux pane nor a working directory.",
				);
		}

		const id = `term_${randomUUID().slice(0, 12)}`;
		const now = Date.now();
		const session: ManagedTerminal = {
			id,
			ownerLogin: user.login,
			expectedPid: params.expectedPid,
			tmuxRootPid,
			agentId: agent.id,
			agentName: agent.name,
			machine: agent.machine ?? "",
			cwd: agent.cwd ?? null,
			mode,
			tmuxPane: mode === "attach" ? pane : null,
			...(mode === "attach" && iterm ? { iterm } : {}),
			cols,
			rows,
			createdAt: now,
			lastActivityAt: now,
			alive: true,
			exitCode: null,
			buffer: "",
			totalChars: 0,
			subscribers: new Set(),
			readingLog: false,
			closeInternal: async () => {},
		};

		if (mode === "attach" && pane) {
			if (params.expectedPid && tmuxRootPid)
				await this.watchPrompt(session, pane, params.expectedPid, tmuxRootPid);
			else await this.startTmuxPipe(session, pane);
		} else if (session.iterm) {
			await this.watchIterm(session, session.iterm);
		} else {
			await this.startPtyShell(session, agent.cwd!, cols, rows);
		}

		this.sessions.set(id, session);
		this.ensureGc();
		return toPublic(session);
	}

	private async findIterm(agent: Agent): Promise<ItermRef | null> {
		if (!this.iterm || !agent.pid || agent.status === "gone") return null;
		try {
			return await this.iterm.find(agent.pid);
		} catch (e) {
			if (e instanceof ItermError) fail("failed_precondition", e.message);
			daemonLog(`iTerm2: ${(e as Error).message}`);
			fail("failed_precondition", "iTerm2 did not answer. Retry.");
		}
	}

	// Draws the end of the iTerm2 session again when it changes. It never
	// resizes the person's window.
	private async watchIterm(s: ManagedTerminal, ref: ItermRef) {
		await this.watchScreen(s, () => this.iterm!.capture(ref, s.cols));
	}

	// Show only the current screen for prompt replies. Never take over a
	// user's pipe-pane stream or resize the terminal on a phone.
	private async watchPrompt(
		s: ManagedTerminal,
		pane: string,
		pid: number,
		rootPid: number,
	) {
		await this.watchScreen(s, async () => {
			const screen = await capture(pane, { ...this.tmuxOpts, ansi: true });
			return screen !== null &&
				(await paneContainsPid(pane, pid, this.tmuxOpts)) === rootPid
				? screen.trimEnd().replace(/\r?\n/g, "\r\n")
				: null;
		});
	}

	/** Polls a screen and draws it again when it changes. Null ends it. */
	private async watchScreen(
		s: ManagedTerminal,
		read: () => Promise<string | null>,
	) {
		let previous: string | null = null;
		let again = false;
		const refresh = async () => {
			if (!s.alive) return;
			if (s.readingLog) {
				again = true;
				return;
			}
			s.readingLog = true;
			try {
				const screen = await read();
				if (screen === null) {
					this.markExit(s, 1);
					return;
				}
				if (screen !== previous && s.alive) {
					previous = screen;
					s.buffer = "";
					this.appendChunk(s, `\x1b[2J\x1b[3J\x1b[H${screen}`);
				}
			} finally {
				s.readingLog = false;
			}
			if (again) {
				again = false;
				await refresh();
			}
		};
		s.redraw = () => void refresh().catch(() => this.markExit(s, 1));
		await refresh();
		if (!s.alive) fail("gone", "The terminal changed.");
		s.pollTimer = setInterval(() => {
			if (s.subscribers.size || (s.lastPoll && Date.now() - s.lastPoll < 3000))
				if (!s.readingLog) s.redraw?.();
		}, 400);
		s.pollTimer.unref?.();
		s.closeInternal = async () => clearInterval(s.pollTimer);
	}

	private async startTmuxPipe(s: ManagedTerminal, pane: string) {
		const initial = await capture(pane, {
			...this.tmuxOpts,
			lines: 400,
			ansi: true,
		});
		if (initial === null)
			fail("gone", "Target tmux pane is no longer running.");
		if (initial) {
			const normalized = initial.replace(/\r?\n/g, "\r\n");
			s.buffer = normalized.slice(-this.maxScrollbackBytes);
			s.totalChars = s.buffer.length;
		}
		let pipe = this.pipes.get(pane);
		if (!pipe) {
			const created: PanePipe = {
				pane,
				sessions: new Set(),
				ready: Promise.resolve(),
				started: false,
				logOffset: 0,
				reading: false,
			};
			created.ready = this.startPipe(created);
			this.pipes.set(pane, created);
			pipe = created;
		}
		const joined = pipe;
		joined.sessions.add(s);
		s.closeInternal = () => this.releasePipe(s, joined);
		try {
			await joined.ready;
		} catch (err) {
			await this.releasePipe(s, joined);
			throw err;
		}
	}

	private async startPipe(pipe: PanePipe) {
		const { pane } = pipe;
		await this.pipeStops.get(pane);
		const dir = await mkdtemp(join(tmpdir(), "pulsar-term-"));
		const logPath = join(dir, "pty.log");
		await writeFile(logPath, "", { mode: 0o600 });
		pipe.tempDir = dir;
		pipe.logPath = logPath;

		// `pipe-pane -o` only toggles: with a stale pipe on the pane it closes
		// that pipe and opens none. Close first, so that this call opens one.
		await pipePaneStop(pane, this.tmuxOpts).catch(() => {});
		const piped = await pipePaneStart(pane, logPath, this.tmuxOpts);
		if (!piped.ok) fail("unreachable", `Could not stream pane: ${piped.error}`);
		pipe.started = true;

		let aliveTicks = 0;
		const logDecoder = new StringDecoder("utf8");
		const flush = async () => {
			if (pipe.reading || !pipe.logPath) return;
			pipe.reading = true;
			try {
				const st = await stat(pipe.logPath).catch(() => null);
				if (st && st.size > pipe.logOffset) {
					const fh = await open(pipe.logPath, "r+");
					try {
						const toRead = Math.min(st.size - pipe.logOffset, 64 * 1024);
						const buf = Buffer.allocUnsafe(toRead);
						const { bytesRead } = await fh.read(buf, 0, toRead, pipe.logOffset);
						if (bytesRead > 0) {
							pipe.logOffset += bytesRead;
							const chunk = logDecoder.write(buf.subarray(0, bytesRead));
							for (const s of pipe.sessions)
								if (s.alive) this.appendChunk(s, chunk);
						}
						// tmux appends, so an empty file is a valid place to continue.
						if (
							pipe.logOffset >= this.maxLogBytes &&
							(await fh.stat()).size === pipe.logOffset
						) {
							await fh.truncate(0);
							pipe.logOffset = 0;
						}
					} finally {
						await fh.close();
					}
				} else {
					aliveTicks += 1;
					if (aliveTicks % 8 === 0) {
						const pid = await panePid(pane, this.tmuxOpts);
						if (!pid) {
							for (const s of pipe.sessions) this.markExit(s, 0);
							this.dropPipe(pipe);
						}
					}
				}
			} catch {
			} finally {
				pipe.reading = false;
			}
		};

		try {
			pipe.watcher = watch(dir, () => void flush());
			pipe.watcher.on("error", (err) => {
				daemonLog(`terminal watcher error: ${String(err)}`);
			});
		} catch {}
		pipe.pollTimer = setInterval(() => void flush(), 120);
		pipe.pollTimer.unref?.();
	}

	private dropPipe(pipe: PanePipe) {
		if (this.pipes.get(pipe.pane) === pipe) this.pipes.delete(pipe.pane);
		pipe.logPath = undefined;
		cleanupMedia(pipe);
	}

	// Stop the tmux pipe only when the last terminal on the pane goes away.
	private async releasePipe(s: ManagedTerminal, pipe: PanePipe) {
		if (!pipe.sessions.delete(s) || pipe.sessions.size) return;
		this.dropPipe(pipe);
		// A newer record for this pane owns the tmux pipe now.
		if (!pipe.started || this.pipes.has(pipe.pane)) return;
		const stop = pipePaneStop(pipe.pane, this.tmuxOpts)
			.catch(() => {})
			.finally(() => {
				if (this.pipeStops.get(pipe.pane) === stop)
					this.pipeStops.delete(pipe.pane);
			});
		this.pipeStops.set(pipe.pane, stop);
		await stop;
	}

	private async startPtyShell(
		s: ManagedTerminal,
		cwd: string,
		cols: number,
		rows: number,
	) {
		if (!(await stat(cwd).catch(() => null))?.isDirectory())
			fail("failed_precondition", `The folder ${cwd} does not exist anymore.`);
		const shell = defaultShell();
		const env: NodeJS.ProcessEnv = {
			// A service has no locale, and then the shell cannot print UTF-8.
			...(!process.env.LC_ALL &&
				!process.env.LC_CTYPE && {
					LANG: process.platform === "darwin" ? "en_US.UTF-8" : "C.UTF-8",
				}),
			...process.env,
			TERM: "xterm-256color",
			COLORTERM: "truecolor",
		};
		// A daemon that was started by hand has the variables of that terminal. This
		// shell is a different one, and startup files must not take it for iTerm.
		for (const k of [
			"ITERM_SESSION_ID",
			"TERM_SESSION_ID",
			"TERM_PROGRAM",
			"TERM_PROGRAM_VERSION",
			"LC_TERMINAL",
			"LC_TERMINAL_VERSION",
			"TMUX",
			"TMUX_PANE",
		])
			delete env[k];
		const pty = await spawnPtyShell({
			shell,
			cwd,
			cols,
			rows,
			env,
			onData: (chunk) => this.appendChunk(s, chunk),
			onExit: (code) => this.markExit(s, code ?? 0),
			onError: (err) => {
				this.appendChunk(s, `\r\n\x1b[31m[${err.message}]\x1b[0m\r\n`);
				this.markExit(s, 1);
			},
		});
		s.pty = pty;
		if (!pty.isPty && s.buffer.length === 0) {
			this.appendChunk(s, `\x1b[32mpulsar\x1b[0m shell (${cwd})\r\n`);
		}
		s.closeInternal = () => pty.kill();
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
		// A viewer on another machine has no stream here, so each poll restarts
		// the time in which it must come back.
		this.streamLeft(s);
		s.lastPoll = s.lastActivityAt;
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
		if (Buffer.byteLength(data, "utf8") > MAX_INPUT_BYTES)
			fail("too_large", "Terminal input exceeds 16 KB limit.");
		const addr = splitAddress(termId);
		if (addr && this.remote) {
			await this.remote.write(addr.machineId, addr.localId, data, ownerLogin);
			return;
		}
		const s = this.getOwned(termId, ownerLogin);
		if (!s.alive) fail("gone", "Terminal session has already exited.");
		this.touch(s);
		if (s.tmuxPane) {
			const res = await sendRawBytes(s.tmuxPane, data, {
				...this.tmuxOpts,
				rootPid: s.tmuxRootPid ?? s.expectedPid,
			});
			if (!res.ok) {
				this.markExit(s, 1);
				fail("gone", res.error);
			}
			return;
		}
		if (s.iterm) {
			const ok = await this.iterm!.send(s.iterm, data).catch(() => null);
			if (ok === null) fail("unreachable", "iTerm2 did not answer. Retry.");
			if (!ok) {
				this.markExit(s, 1);
				fail("gone", "The agent does not run in that terminal anymore.");
			}
			s.redraw?.();
			return;
		}
		if (s.pty?.write(data)) {
			return;
		}
		fail("gone", "Terminal input stream is closed.");
	}

	async resize(
		termId: string,
		ownerLogin: string,
		cols: number,
		rows: number,
	): Promise<void> {
		const c = clampInt(cols, DEFAULT_COLS, 20, 400);
		const r = clampInt(rows, DEFAULT_ROWS, 5, 150);
		const addr = splitAddress(termId);
		if (addr && this.remote) {
			await this.remote.resize(addr.machineId, addr.localId, c, r, ownerLogin);
			return;
		}
		const s = this.getOwned(termId, ownerLogin);
		s.cols = c;
		s.rows = r;
		this.touch(s);
		if (s.tmuxPane && s.alive && !s.expectedPid)
			await resizePane(s.tmuxPane, c, r, this.tmuxOpts);
		else if (s.pty && s.alive) s.pty.resize(c, r);
		else if (s.iterm && s.alive) s.redraw?.();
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
			if (!this.remote) fail("unreachable", "Federation is not connected.");
			return this.subscribeRemote(
				addr.machineId,
				addr.localId,
				ownerLogin,
				signal,
			);
		}
		const s = this.getOwned(termId, ownerLogin);
		let sub: Subscriber | null = null;
		let ping: ReturnType<typeof setInterval> | null = null;
		return sseStream(
			signal,
			() => {
				if (sub) {
					s.subscribers.delete(sub);
					sub = null;
					this.streamLeft(s);
				}
				if (ping) {
					clearInterval(ping);
					ping = null;
				}
			},
			(frame, finish, raw) => {
				frame("ready", { terminal: toPublic(s), snapshot: s.buffer });
				if (!s.alive) return finish("exit", { exitCode: s.exitCode });
				sub = (ev) => {
					if (ev.type === "data") frame("data", { chunk: ev.chunk ?? "" });
					else finish("exit", { exitCode: ev.exitCode ?? null });
				};
				s.subscribers.add(sub);
				this.touch(s);
				ping = setInterval(() => raw(": ping\n\n"), SSE_PING_MS);
				ping.unref?.();
			},
		);
	}

	private subscribeRemote(
		machineId: string,
		localId: string,
		ownerLogin: string,
		signal?: AbortSignal,
	): ReadableStream<Uint8Array> {
		const remote = this.remote!;
		let timer: ReturnType<typeof setInterval> | null = null;
		let cursor = 0;
		return sseStream(
			signal,
			() => {
				if (timer) {
					clearInterval(timer);
					timer = null;
				}
			},
			async (frame, finish, _raw, isClosed) => {
				try {
					const first = await remote.poll(machineId, localId, 0, ownerLogin);
					if (isClosed()) return;
					cursor = first.cursor;
					frame("ready", {
						terminal: {
							...first.terminal,
							id: `${machineId}/${first.terminal.id}`,
						},
						snapshot: first.chunk,
					});
					if (!first.alive) return finish("exit", { exitCode: first.exitCode });
				} catch (err) {
					return finish("exit", {
						exitCode: 1,
						error: err instanceof Error ? err.message : String(err),
					});
				}
				let polling = false;
				timer = setInterval(() => {
					if (isClosed() || polling) return;
					polling = true;
					void remote
						.poll(machineId, localId, cursor, ownerLogin)
						.then((res) => {
							cursor = res.cursor;
							if (res.chunk) frame("data", { chunk: res.chunk });
							if (!res.alive) finish("exit", { exitCode: res.exitCode });
						})
						.catch(() => finish("exit", { exitCode: 1 }))
						.finally(() => {
							polling = false;
						});
				}, 150);
				timer.unref?.();
			},
		);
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

function sseStream(
	signal: AbortSignal | undefined,
	onCleanup: () => void,
	run: (
		frame: (event: string, payload: unknown) => void,
		finish: (event: string, payload: unknown) => void,
		raw: (text: string) => void,
		isClosed: () => boolean,
	) => void | Promise<void>,
): ReadableStream<Uint8Array> {
	const enc = new TextEncoder();
	let closed = false;
	const stop = () => {
		if (closed) return;
		closed = true;
		onCleanup();
	};
	return new ReadableStream<Uint8Array>({
		start: (controller) => {
			const raw = (text: string) => {
				if (closed) return;
				try {
					controller.enqueue(enc.encode(text));
				} catch {
					stop();
				}
			};
			const frame = (event: string, payload: unknown) =>
				raw(`event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`);
			const finish = (event: string, payload: unknown) => {
				frame(event, payload);
				const wasClosed = closed;
				stop();
				if (!wasClosed) {
					try {
						controller.close();
					} catch {}
				}
			};
			signal?.addEventListener("abort", stop, { once: true });
			return run(frame, finish, raw, () => closed);
		},
		cancel: stop,
	});
}
