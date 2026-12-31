import { type ChildProcess, spawn } from "node:child_process";
import { constants } from "node:fs";
import { access } from "node:fs/promises";
import { delimiter, join } from "node:path";
import type { Writable } from "node:stream";
import { StringDecoder } from "node:string_decoder";

export interface PtyHandle {
	readonly isPty: boolean;
	write(data: string): boolean;
	resize(cols: number, rows: number): void;
	kill(): Promise<void>;
}

export interface SpawnPtyOptions {
	shell: string;
	cwd: string;
	cols: number;
	rows: number;
	env: NodeJS.ProcessEnv;
	/** python3 binary for the PTY bridge. Default: search the host. */
	python?: string;
	onData: (chunk: string) => void;
	onExit: (code: number | null) => void;
	onError: (err: Error) => void;
}

const PTY_BRIDGE_PY = [
	"import fcntl, os, pty, select, signal, struct, sys, termios, time",
	"shell, cols, rows = sys.argv[1], int(sys.argv[2]), int(sys.argv[3])",
	"argv = [shell, '-i'] if os.path.basename(shell) not in ('sh', 'dash', 'ash') else [shell]",
	"master, slave = pty.openpty()",
	"def winsz(c, r):",
	"    fcntl.ioctl(master, termios.TIOCSWINSZ, struct.pack('HHHH', r, c, 0, 0))",
	"winsz(cols, rows)",
	"pid = os.fork()",
	"if pid == 0:",
	"    os.close(master)",
	"    try: os.close(3)",
	"    except OSError: pass",
	"    os.setsid()",
	"    try: fcntl.ioctl(slave, termios.TIOCSCTTY, 0)",
	"    except OSError: pass",
	"    os.dup2(slave, 0); os.dup2(slave, 1); os.dup2(slave, 2)",
	"    if slave > 2: os.close(slave)",
	"    os.execvp(shell, argv)",
	"os.close(slave)",
	"for fd in (master, 0, 3):",
	"    try: os.set_blocking(fd, False)",
	"    except OSError: pass",
	"stopping = False",
	"code = 0",
	"def stop_child():",
	"    global stopping, code",
	"    if stopping: return",
	"    stopping = True",
	"    for sig in (signal.SIGHUP, signal.SIGTERM):",
	"        try: os.killpg(pid, sig)",
	"        except ProcessLookupError: return",
	"    deadline = time.monotonic() + 0.15",
	"    while time.monotonic() < deadline:",
	"        try:",
	"            wpid, st = os.waitpid(pid, os.WNOHANG)",
	"            if wpid == pid:",
	"                code = os.waitstatus_to_exitcode(st)",
	"                return",
	"        except ChildProcessError: return",
	"        time.sleep(0.01)",
	"    try: os.killpg(pid, signal.SIGKILL)",
	"    except ProcessLookupError: pass",
	"    try:",
	"        wpid, st = os.waitpid(pid, os.WNOHANG)",
	"        if wpid == pid: code = os.waitstatus_to_exitcode(st)",
	"    except ChildProcessError: pass",
	"signal.signal(signal.SIGTERM, lambda *_: stop_child())",
	"signal.signal(signal.SIGHUP, lambda *_: stop_child())",
	"open_fds = [master, 0, 3]",
	"ctl = b''",
	// Input waits here while the program is busy with its own output, so that
	// this loop can read that output.
	"pending = b''",
	"while master in open_fds and not stopping:",
	"    reads = [fd for fd in open_fds if fd != 0 or not pending]",
	"    try: r, w, _ = select.select(reads, [master] if pending else [], [], 0.25)",
	"    except InterruptedError: continue",
	"    if w:",
	"        try: pending = pending[os.write(master, pending):]",
	"        except BlockingIOError: pass",
	"        except OSError: pending = b''",
	"    for fd in list(r):",
	"        try: data = os.read(fd, 16384)",
	"        except BlockingIOError: continue",
	"        except OSError: data = b''",
	"        if fd == master:",
	"            if not data:",
	"                open_fds.remove(master); break",
	"            view = memoryview(data)",
	"            while view:",
	"                try: n = os.write(1, view); view = view[n:]",
	"                except BlockingIOError: select.select([], [1], []); continue",
	"                except OSError: open_fds.remove(master); break",
	"        elif fd == 0:",
	"            if not data:",
	"                open_fds.remove(0); stop_child(); break",
	"            pending = data",
	"        elif fd == 3:",
	"            if not data:",
	"                open_fds.remove(3); continue",
	"            ctl += data",
	"            while b'\\n' in ctl:",
	"                line, ctl = ctl.split(b'\\n', 1)",
	"                parts = line.split()",
	"                if len(parts) == 3 and parts[0] == b'R':",
	"                    try:",
	"                        nc, nr = int(parts[1]), int(parts[2])",
	"                        winsz(nc, nr)",
	"                        os.killpg(pid, signal.SIGWINCH)",
	"                    except Exception: pass",
	"    if stopping: break",
	"    try:",
	"        wpid, st = os.waitpid(pid, os.WNOHANG)",
	"        if wpid == pid:",
	"            code = os.waitstatus_to_exitcode(st)",
	"            while True:",
	"                try: tail = os.read(master, 16384)",
	"                except (BlockingIOError, OSError): tail = b''",
	"                if not tail: break",
	"                try: os.write(1, tail)",
	"                except OSError: break",
	"            break",
	"    except ChildProcessError: break",
	"try: os.close(master)",
	"except OSError: pass",
	// The terminal can end just before the shell can be reaped. The wait has a
	// limit, because a shell can also close its terminal and stay alive.
	"deadline = time.monotonic() + 0.5",
	"while time.monotonic() < deadline:",
	"    try: wpid, st = os.waitpid(pid, os.WNOHANG)",
	"    except ChildProcessError: break",
	"    if wpid == pid:",
	"        code = os.waitstatus_to_exitcode(st)",
	"        break",
	"    time.sleep(0.01)",
	"sys.exit(max(0, min(255, code)) if code >= 0 else 128 + (-code))",
].join("\n");

export async function findPython3(
	candidates = [
		"/opt/homebrew/bin/python3",
		"/usr/local/bin/python3",
		"/usr/bin/python3",
	],
	pathEnv = process.env.PATH ?? "",
): Promise<string | null> {
	const onPath = pathEnv
		.split(delimiter)
		.filter(Boolean)
		.map((dir) => join(dir, "python3"));
	for (const p of [...candidates, ...onPath]) {
		try {
			await access(p, constants.X_OK);
			return p;
		} catch {}
	}
	return null;
}

function killProcess(child: ChildProcess): Promise<void> {
	if (child.killed || child.exitCode !== null) return Promise.resolve();
	child.kill("SIGTERM");
	return new Promise<void>((resolve) => {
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

function spawnRawChild(opts: SpawnPtyOptions): PtyHandle {
	const child = spawn(opts.shell, [], {
		cwd: opts.cwd,
		env: opts.env,
		stdio: ["pipe", "pipe", "pipe"],
	});
	opts.onData(`\x1b[32mpulsar\x1b[0m shell (${opts.cwd})\r\n`);
	const makeOnBytes = () => {
		const decoder = new StringDecoder("utf8");
		return (chunk: Buffer) => {
			const text = decoder.write(chunk).replace(/\r?\n/g, "\r\n");
			if (text) opts.onData(text);
		};
	};
	child.stdout?.on("data", makeOnBytes());
	child.stderr?.on("data", makeOnBytes());
	child.on("close", (code) => opts.onExit(code ?? 0));
	child.on("error", (err) => opts.onError(err));
	child.stdin?.on("error", () => {});
	return {
		isPty: false,
		write(data: string) {
			if (!child.stdin?.writable) return false;
			const normalized = data === "\r" ? "\n" : data.replaceAll("\r", "\n");
			child.stdin.write(normalized);
			if (normalized === "\x03") child.kill("SIGINT");
			return true;
		},
		resize() {},
		kill: () => killProcess(child),
	};
}

export async function spawnPtyShell(opts: SpawnPtyOptions): Promise<PtyHandle> {
	if (process.platform === "win32") return spawnRawChild(opts);
	const python = opts.python ?? (await findPython3());
	if (!python) return spawnRawChild(opts);

	return new Promise<PtyHandle>((resolve) => {
		let settled = false;
		const child = spawn(
			python,
			[
				"-u",
				"-c",
				PTY_BRIDGE_PY,
				opts.shell,
				String(opts.cols),
				String(opts.rows),
			],
			{
				cwd: opts.cwd,
				env: opts.env,
				stdio: ["pipe", "pipe", "pipe", "pipe"],
			},
		);

		const stdoutDecoder = new StringDecoder("utf8");
		const stderrDecoder = new StringDecoder("utf8");
		const ctl = (child.stdio[3] as Writable | null) ?? null;
		child.stdin?.on("error", () => {});
		ctl?.on("error", () => {});

		const handle: PtyHandle = {
			isPty: true,
			write(data: string) {
				if (!child.stdin?.writable) return false;
				// False from this write means that the input waits in a queue.
				child.stdin.write(data);
				return true;
			},
			resize(cols: number, rows: number) {
				if (ctl?.writable) {
					try {
						ctl.write(`R ${Math.round(cols)} ${Math.round(rows)}\n`);
					} catch {}
				}
			},
			async kill() {
				try {
					ctl?.end();
				} catch {}
				try {
					child.stdin?.end();
				} catch {}
				await killProcess(child);
			},
		};

		let spawnFallback: ReturnType<typeof setTimeout> | undefined;
		const settle = (value: PtyHandle) => {
			if (settled) return;
			settled = true;
			if (spawnFallback) {
				clearTimeout(spawnFallback);
				spawnFallback = undefined;
			}
			resolve(value);
		};

		// A child that did not start still emits `close`. After the switch to
		// the raw shell, its events must not reach the session.
		let replaced = false;
		const onPreSpawnError = (err: Error) => {
			if (replaced) return;
			if (settled) {
				opts.onError(err);
				return;
			}
			replaced = true;
			settle(spawnRawChild(opts));
		};

		child.once("spawn", () => settle(handle));
		child.on("error", onPreSpawnError);
		if (typeof child.pid === "number" && child.pid > 0) {
			spawnFallback = setTimeout(() => settle(handle), 50);
			spawnFallback.unref?.();
		}

		child.stdout?.on("data", (chunk: Buffer) => {
			const text = stdoutDecoder.write(chunk);
			if (text) opts.onData(text);
		});
		child.stderr?.on("data", (chunk: Buffer) => {
			const text = stderrDecoder.write(chunk).replace(/\r?\n/g, "\r\n");
			if (text) opts.onData(text);
		});
		child.on("close", (code) => {
			if (replaced) return;
			const tailOut = stdoutDecoder.end();
			if (tailOut) opts.onData(tailOut);
			const tailErr = stderrDecoder.end();
			if (tailErr) opts.onData(tailErr.replace(/\r?\n/g, "\r\n"));
			settle(handle);
			opts.onExit(code ?? 0);
		});
	});
}
