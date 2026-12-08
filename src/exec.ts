import { spawn } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import { killTree, platformCommandAsync } from "./win-command.ts";

/**
 * Child processes for the daemon. The daemon must never block its event loop
 * on a child: on a busy machine `ps`, `git` or `lsof` can take seconds, and a
 * synchronous call stalls every socket and HTTPS request for that long. These
 * run asynchronously, with a timeout, and at most a few at a time: background
 * work (scans, refreshes) and user-triggered work (push, interrupt,
 * set_identity) wait in separate lanes, so a user action never queues behind
 * slow scan children.
 */

export type Lane = "background" | "user";

export interface ExecResult {
	ok: boolean;
	stdout: string;
	/** Exit code; null when the process was killed or never started. */
	code: number | null;
	/** Killed by the timeout (the machine is slow), as opposed to failing. */
	timedOut: boolean;
	/** Killed because its output passed `maxBuffer` (stdout holds what came first). */
	overflow?: boolean;
	error: string | null;
	/** Everything it wrote to stderr (`error` keeps only the first 300 characters). */
	stderr?: string;
}

export interface ExecOptions {
	timeoutMs?: number;
	maxBuffer?: number;
	env?: NodeJS.ProcessEnv;
	/** Optional standard input for a command running without group mode. */
	stdin?: string;
	cwd?: string;
	lane?: Lane;
	/**
	 * How a timeout kills it; SIGKILL by default. SIGTERM lets a child clean
	 * up (git removes its lock files); SIGKILL follows a few seconds later.
	 */
	killSignal?: NodeJS.Signals;
	/**
	 * Run it in its own process group and signal the whole group on timeout,
	 * so what it started (git's hooks, ssh) stops too and its output closes.
	 */
	group?: boolean;
}

/** Runs at most `max` tasks at once; the rest wait in order. */
export class Limiter {
	private active = 0;
	private queue: Array<() => void> = [];

	readonly max: number;

	constructor(max: number) {
		this.max = max;
	}

	get running() {
		return this.active;
	}

	get waiting() {
		return this.queue.length;
	}

	async run<T>(task: () => Promise<T>): Promise<T> {
		if (this.active >= this.max)
			await new Promise<void>((r) => this.queue.push(r));
		this.active++;
		// Starting a process blocks the loop briefly (fork/exec; 100 ms and more
		// on a loaded Mac). One start per turn of the loop, so requests are
		// served between the starts of a burst.
		await new Promise<void>((r) => setImmediate(r));
		try {
			return await task();
		} finally {
			this.active--;
			this.queue.shift()?.();
		}
	}
}

const LANES: Record<Lane, Limiter> = {
	background: new Limiter(4),
	user: new Limiter(4),
};

/** Children running and queued, per lane (for `pulsar status`). */
export function execStats() {
	return Object.fromEntries(
		Object.entries(LANES).map(([lane, l]) => [
			lane,
			{ running: l.running, waiting: l.waiting },
		]),
	) as Record<Lane, { running: number; waiting: number }>;
}

/** Runs a command; never throws. 4 s timeout and 8 MB of output by default. */
export function exec(
	cmd: string,
	args: string[],
	opts: ExecOptions = {},
): Promise<ExecResult> {
	const lane = LANES[opts.lane ?? "background"];
	return lane.run(() => runSpawned(cmd, args, opts));
}

/**
 * Spawns one child (optionally in its own process group when `opts.group` is
 * set), enforces timeout and output limits, and drains lingering handles.
 */
function runSpawned(
	cmd: string,
	args: string[],
	opts: ExecOptions,
): Promise<ExecResult> {
	const timeoutMs = opts.timeoutMs ?? 4000;
	const max = opts.maxBuffer ?? 8 * 1024 * 1024;
	const signal = opts.killSignal ?? "SIGKILL";
	const group = Boolean(opts.group);
	const hasStdin = !group && opts.stdin !== undefined;
	return platformCommandAsync(cmd, args, opts).then(
		(run) =>
			new Promise<ExecResult>((resolve) => {
				const child = spawn(run.cmd, run.args, {
					detached: group && process.platform !== "win32",
					windowsHide: true,
					...(run.windowsVerbatimArguments
						? { windowsVerbatimArguments: true }
						: {}),
					stdio: [hasStdin ? "pipe" : "ignore", "pipe", "pipe"],
					...(opts.env ? { env: opts.env } : {}),
					...(opts.cwd ? { cwd: opts.cwd } : {}),
				});
				const out = { text: "", decoder: new StringDecoder("utf8") };
				const errOut = { text: "", decoder: new StringDecoder("utf8") };
				let remaining = max;
				let timedOut = false;
				let overflow = false;
				let spawnError: Error | null = null;
				const kill = (sig: NodeJS.Signals) => {
					if (group) {
						if (child.pid) killTree(child.pid, sig);
					} else {
						child.kill(sig);
					}
				};
				const stop = (sig: NodeJS.Signals) => {
					kill(sig);
					if (sig !== "SIGKILL") {
						hard ??= setTimeout(() => kill("SIGKILL"), KILL_GRACE_MS);
						hard.unref?.();
					}
				};
				let hard: ReturnType<typeof setTimeout> | undefined;
				let drain: ReturnType<typeof setTimeout> | undefined;
				const timer = setTimeout(() => {
					timedOut = true;
					stop(signal);
				}, timeoutMs);
				const take = (stream: typeof out) => (chunk: Buffer) => {
					if (overflow) return;
					const size = Math.min(remaining, chunk.length);
					stream.text += stream.decoder.write(chunk.subarray(0, size));
					remaining -= size;
					if (size < chunk.length) {
						overflow = true;
						stop("SIGKILL");
					}
				};
				child.stdout?.on("data", take(out));
				child.stderr?.on("data", take(errOut));
				child.on("error", (e) => {
					spawnError = e;
				});
				// If a killed child leaves grandchildren holding stdout/stderr pipes
				// open (notably MSYS2 hooks on Windows), release the streams shortly
				// after exit so close fires reliably.
				child.on("exit", () => {
					if (!timedOut && !overflow) return;
					drain ??= setTimeout(() => {
						child.stdout?.destroy();
						child.stderr?.destroy();
					}, 500);
					drain.unref?.();
				});
				child.on("close", (code) => {
					clearTimeout(timer);
					clearTimeout(hard);
					clearTimeout(drain);
					// Discard an incomplete character at a truncated stream boundary.
					const stdout = out.text + (overflow ? "" : out.decoder.end());
					const stderr = errOut.text + (overflow ? "" : errOut.decoder.end());
					if (code === 0 && !timedOut && !overflow && !spawnError)
						return resolve({
							ok: true,
							stdout,
							code: 0,
							timedOut: false,
							error: null,
							stderr,
						});
					const err = spawnError as Error | null;
					resolve({
						ok: false,
						stdout,
						code: overflow || timedOut || spawnError ? null : code,
						timedOut: timedOut && !overflow,
						...(overflow ? { overflow } : {}),
						error: String(stderr || err?.message || `exit ${code}`)
							.trim()
							.slice(0, 300),
						stderr,
					});
				});
				if (hasStdin) {
					child.stdin?.on("error", () => {});
					child.stdin?.end(opts.stdin);
				}
			}),
	);
}

/** After a timeout with a gentler signal, how long until SIGKILL. */
const KILL_GRACE_MS = 5000;

/** stdout of a command, trimmed; null on any failure. */
export async function execText(
	cmd: string,
	args: string[],
	opts: ExecOptions = {},
): Promise<string | null> {
	const r = await exec(cmd, args, opts);
	return r.ok ? r.stdout.trim() || null : null;
}
