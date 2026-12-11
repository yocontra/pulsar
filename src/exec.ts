import { spawn } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import { killTree, platformCommandAsync } from "./win-command.ts";

export type Lane = "background" | "user";

export interface ExecResult {
	ok: boolean;
	stdout: string;
	code: number | null;
	timedOut: boolean;
	overflow?: boolean;
	error: string | null;
	stderr?: string;
}

export interface ExecOptions {
	timeoutMs?: number;
	maxBuffer?: number;
	env?: NodeJS.ProcessEnv;
	stdin?: string;
	cwd?: string;
	lane?: Lane;
	killSignal?: NodeJS.Signals;
	group?: boolean;
}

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
		while (this.active >= this.max)
			await new Promise<void>((r) => this.queue.push(r));
		this.active++;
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

export function execStats() {
	return Object.fromEntries(
		Object.entries(LANES).map(([lane, l]) => [
			lane,
			{ running: l.running, waiting: l.waiting },
		]),
	) as Record<Lane, { running: number; waiting: number }>;
}

export function exec(
	cmd: string,
	args: string[],
	opts: ExecOptions = {},
): Promise<ExecResult> {
	const lane = LANES[opts.lane ?? "background"];
	return lane.run(() => runSpawned(cmd, args, opts));
}

async function runSpawned(
	cmd: string,
	args: string[],
	opts: ExecOptions,
): Promise<ExecResult> {
	const timeoutMs = opts.timeoutMs ?? 4000;
	const max = opts.maxBuffer ?? 8 * 1024 * 1024;
	const signal = opts.killSignal ?? "SIGKILL";
	const group = Boolean(opts.group);
	const hasStdin = !group && opts.stdin !== undefined;
	const run = await platformCommandAsync(cmd, args, opts);
	return new Promise<ExecResult>((resolve) => {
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
		let drain: ReturnType<typeof setTimeout> | undefined;
		const scheduleDrain = () => {
			drain ??= setTimeout(() => {
				child.stdout?.destroy();
				child.stderr?.destroy();
			}, 500);
			drain.unref?.();
		};
		const kill = (sig: NodeJS.Signals) => {
			if (group || run.windowsVerbatimArguments) {
				if (child.pid) killTree(child.pid, sig);
			} else {
				child.kill(sig);
			}
		};
		const stop = (sig: NodeJS.Signals) => {
			kill(sig);
			if (child.exitCode !== null || child.signalCode !== null) scheduleDrain();
			if (sig !== "SIGKILL") {
				hard ??= setTimeout(() => kill("SIGKILL"), KILL_GRACE_MS);
				hard.unref?.();
			}
		};
		let hard: ReturnType<typeof setTimeout> | undefined;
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
		child.on("exit", () => {
			if (timedOut || overflow) scheduleDrain();
		});
		child.on("close", (code) => {
			clearTimeout(timer);
			clearTimeout(hard);
			clearTimeout(drain);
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
	});
}

const KILL_GRACE_MS = 5000;

export async function execText(
	cmd: string,
	args: string[],
	opts: ExecOptions = {},
): Promise<string | null> {
	const r = await exec(cmd, args, opts);
	return r.ok ? r.stdout.trim() || null : null;
}
