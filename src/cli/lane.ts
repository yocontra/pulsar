import { type ChildProcess, spawn } from "node:child_process";
import type { LaneTaskInfo } from "../http/wire.ts";
import { killTree } from "../win-command.ts";
import { platformCommand } from "../win-command-sync.ts";
import { operatorClient } from "./shared.ts";

export interface LaneRunClient {
	call<T = unknown>(
		method: string,
		params?: Record<string, unknown>,
	): Promise<T>;
	close?: () => void;
}

export interface LaneRunContext {
	client?: LaneRunClient;
	/** Opens a new client after the daemon closed the connection. */
	reconnect?: () => Promise<LaneRunClient>;
	spawn?: (
		cmd: string,
		args: string[],
		opts: { env: NodeJS.ProcessEnv; stdio: "inherit" },
	) => Pick<ChildProcess, "once" | "kill" | "removeListener">;
	onSignal?: (sig: NodeJS.Signals, handler: () => void) => () => void;
	stdout?: (line: string) => void;
	stderr?: (line: string) => void;
}

export interface ParsedLaneRunArgs {
	slug: string;
	labels: Record<string, string>;
	from: string[];
	leaseSec: number;
	cmd: string;
	cmdArgs: string[];
}

export function parseLaneRunArgs(args: string[]): ParsedLaneRunArgs {
	const sepIdx = args.indexOf("--");
	const optArgs = sepIdx === -1 ? args : args.slice(0, sepIdx);
	const cmdArgv = sepIdx === -1 ? [] : args.slice(sepIdx + 1);
	if (cmdArgv.length === 0 || !cmdArgv[0]) {
		throw new Error(
			"Usage: pulsar lane run <slug> [--label k=v] [--from owner] [--lease sec] -- <cmd>",
		);
	}

	const labels: Record<string, string> = {};
	const from: string[] = [];
	let leaseSec = 300;
	let slug = "";

	for (let i = 0; i < optArgs.length; i++) {
		const tok = optArgs[i]!;
		if (tok === "--label") {
			const pair = optArgs[++i];
			const eq = pair?.indexOf("=") ?? -1;
			if (!pair || eq <= 0) {
				throw new Error(`Invalid --label "${pair ?? ""}"; expected k=v.`);
			}
			labels[pair.slice(0, eq).trim()] = pair.slice(eq + 1);
		} else if (tok.startsWith("--label=")) {
			const pair = tok.slice(8);
			const eq = pair.indexOf("=");
			if (eq <= 0) {
				throw new Error(`Invalid --label "${pair}"; expected k=v.`);
			}
			labels[pair.slice(0, eq).trim()] = pair.slice(eq + 1);
		} else if (tok === "--from") {
			const owner = optArgs[++i]?.trim();
			if (!owner) throw new Error("--from requires an owner id.");
			from.push(owner);
		} else if (tok.startsWith("--from=")) {
			const owner = tok.slice(7).trim();
			if (!owner) throw new Error("--from requires an owner id.");
			from.push(owner);
		} else if (tok === "--lease") {
			const raw = Number(optArgs[++i]);
			if (!Number.isFinite(raw) || raw < 10) {
				throw new Error("--lease must be a number >= 10 seconds.");
			}
			leaseSec = Math.round(raw);
		} else if (tok.startsWith("--lease=")) {
			const raw = Number(tok.slice(8));
			if (!Number.isFinite(raw) || raw < 10) {
				throw new Error("--lease must be a number >= 10 seconds.");
			}
			leaseSec = Math.round(raw);
		} else if (!tok.startsWith("-") && !slug) {
			slug = tok.startsWith("lane:") ? tok.slice(5) : tok;
		} else {
			throw new Error(`Unknown option "${tok}" for pulsar lane run.`);
		}
	}

	if (!slug) {
		throw new Error(
			"Usage: pulsar lane run <slug> [--label k=v] [--from owner] [--lease sec] -- <cmd>",
		);
	}

	return {
		slug,
		labels,
		from,
		leaseSec,
		cmd: cmdArgv[0]!,
		cmdArgs: cmdArgv.slice(1),
	};
}

// The daemon limits a lease to one day (clampLeaseSec in service/lanes.ts).
const MAX_LEASE_SEC = 86_400;

export const renewMs = (leaseSec: number) =>
	Math.max(1000, Math.floor((Math.min(leaseSec, MAX_LEASE_SEC) * 1000) / 3));

function isClaimLostError(err: unknown): boolean {
	if (!err || typeof err !== "object") return false;
	const e = err as {
		reason?: unknown;
		data?: { reason?: unknown };
		message?: unknown;
	};
	return (
		e.reason === "claim_lost" ||
		e.data?.reason === "claim_lost" ||
		(typeof e.message === "string" && e.message.includes("claim_lost"))
	);
}

// The two errors that DaemonClient gives when the socket is gone.
const isDisconnected = (err: unknown): boolean =>
	err instanceof Error &&
	/^(not connected to the Pulsar daemon|daemon connection closed)/.test(
		err.message,
	);

// npm and other .cmd shims need a shell on Windows, and stop only as a tree.
const spawnCommand: NonNullable<LaneRunContext["spawn"]> = (
	cmd,
	args,
	opts,
) => {
	const run = platformCommand(cmd, args, { env: opts.env });
	const child = spawn(run.cmd, run.args, {
		...opts,
		...(run.windowsVerbatimArguments && { windowsVerbatimArguments: true }),
	});
	if (process.platform === "win32")
		child.kill = (signal) => {
			if (child.pid === undefined) return false;
			killTree(child.pid, (signal ?? "SIGTERM") as NodeJS.Signals);
			return true;
		};
	return child;
};

const FINAL_RETRY_MS = 60_000;
const RELEASE_RETRY_MS = 5_000;

/**
 * Implements `pulsar lane run <slug> [--label k=v] [--from owner] [--lease sec] -- <cmd>`.
 * Claims a task, sets `PULSAR_TASK_ID`, renews the lease at 1/3 interval,
 * completes on exit 0, fails on non-zero, releases on SIGINT/SIGTERM, and
 * kills the child process if renewal returns `claim_lost`.
 */
export async function runLaneRun(
	args: string[],
	ctx: LaneRunContext = {},
): Promise<number> {
	const parsed = parseLaneRunArgs(args);
	const ownClient = !ctx.client;
	let client: LaneRunClient = ctx.client ?? (await operatorClient());
	const connect = ctx.reconnect ?? (ownClient ? operatorClient : null);
	let closed = false;
	let reconnecting: Promise<void> | null = null;
	const reconnect = (dead: LaneRunClient) => {
		if (client !== dead) return Promise.resolve();
		reconnecting ??= connect!()
			.then((fresh) => {
				if (closed) return fresh.close?.();
				dead.close?.();
				client = fresh;
			})
			.finally(() => {
				reconnecting = null;
			});
		return reconnecting;
	};
	// A daemon restart closes the socket, but the claim stays valid.
	const callAgain = async (
		method: string,
		params: Record<string, unknown>,
		retryMs: number,
	) => {
		const end = Date.now() + retryMs;
		for (;;) {
			const used = client;
			try {
				return await used.call(method, params);
			} catch (err) {
				if (!connect || !isDisconnected(err)) throw err;
				if (closed || Date.now() >= end) throw err;
			}
			try {
				await reconnect(used);
			} catch (err) {
				if (closed || Date.now() >= end) throw err;
				await new Promise((r) => setTimeout(r, 500));
			}
		}
	};
	const spawnFn = ctx.spawn ?? spawnCommand;
	const stdout = ctx.stdout ?? ((line: string) => console.log(line));
	const stderr =
		ctx.stderr ?? ((line: string) => process.stderr.write(`${line}\n`));
	const bindSignal =
		ctx.onSignal ??
		((sig: NodeJS.Signals, handler: () => void) => {
			process.on(sig, handler);
			return () => {
				process.off(sig, handler);
			};
		});

	try {
		const claimParams: Record<string, unknown> = {
			slug: parsed.slug,
			leaseSec: parsed.leaseSec,
		};
		if (Object.keys(parsed.labels).length > 0) {
			claimParams.label = parsed.labels;
		}
		if (parsed.from.length > 0) {
			claimParams.from = parsed.from;
		}

		const claimed = await client.call<{
			task: (LaneTaskInfo & { claimToken?: string }) | null;
			claimToken?: string;
		}>("lanes.claim", claimParams);

		const task = claimed.task;
		if (!task) {
			stdout(`lane:${parsed.slug}: no ready task to claim.`);
			return 0;
		}

		const claimToken = claimed.claimToken ?? task.claimToken;
		const claimEpoch = task.claimEpoch;
		const auth = {
			...(claimEpoch !== undefined ? { epoch: claimEpoch } : {}),
			...(claimToken !== undefined ? { token: claimToken } : {}),
		};

		const child = spawnFn(parsed.cmd, parsed.cmdArgs, {
			env: {
				...process.env,
				PULSAR_TASK_ID: task.id,
				PULSAR_LANE_SLUG: task.laneSlug,
				...(claimEpoch !== undefined
					? { PULSAR_CLAIM_EPOCH: String(claimEpoch) }
					: {}),
				...(claimToken !== undefined ? { PULSAR_CLAIM_TOKEN: claimToken } : {}),
			},
			stdio: "inherit",
		});

		let finished = false;
		let claimLost = false;
		let interruptedSignal: NodeJS.Signals | null = null;
		let releasePromise: Promise<unknown> | null = null;

		const releaseOnce = () => {
			if (!releasePromise) {
				releasePromise = callAgain(
					"lanes.release",
					{ taskId: task.id, ...auth },
					RELEASE_RETRY_MS,
				).catch(() => {});
			}
			return releasePromise;
		};

		let timer: ReturnType<typeof setInterval> | null = setInterval(() => {
			if (finished || claimLost || interruptedSignal) return;
			void callAgain(
				"lanes.heartbeat",
				{
					taskId: task.id,
					leaseSec: parsed.leaseSec,
					...auth,
				},
				renewMs(parsed.leaseSec) / 2,
			).catch((err) => {
				if (finished || claimLost || interruptedSignal) return;
				if (isClaimLostError(err)) {
					claimLost = true;
					if (timer) {
						clearInterval(timer);
						timer = null;
					}
					stderr(`pulsar: claim lost for ${task.id}; stopping child.`);
					child.kill("SIGTERM");
				} else
					stderr(
						`pulsar: could not renew the lease of ${task.id}: ${(err as Error).message}`,
					);
			});
		}, renewMs(parsed.leaseSec));
		if (typeof timer.unref === "function") timer.unref();

		const onSig = (sig: NodeJS.Signals) => {
			if (finished || interruptedSignal) return;
			interruptedSignal = sig;
			if (timer) {
				clearInterval(timer);
				timer = null;
			}
			void releaseOnce();
			child.kill(sig);
		};

		const offInt = bindSignal("SIGINT", () => onSig("SIGINT"));
		const offTerm = bindSignal("SIGTERM", () => onSig("SIGTERM"));

		const exit = await new Promise<{
			code: number | null;
			signal: NodeJS.Signals | null;
			error?: string;
		}>((resolve) => {
			child.once("exit", (code, signal) => resolve({ code, signal }));
			child.once("error", (err) =>
				resolve({
					code: 1,
					signal: null,
					error: `could not start ${parsed.cmd}: ${err.message}`,
				}),
			);
		});

		finished = true;
		if (timer) clearInterval(timer);
		offInt();
		offTerm();

		if (exit.error) stderr(`pulsar: ${exit.error}`);
		if (claimLost) return 1;
		if (interruptedSignal) {
			await releaseOnce();
			return interruptedSignal === "SIGINT" ? 130 : 143;
		}
		if (exit.code === 0) {
			await callAgain(
				"lanes.complete",
				{
					taskId: task.id,
					result: "exit 0",
					...auth,
				},
				FINAL_RETRY_MS,
			);
			return 0;
		}
		await callAgain(
			"lanes.fail",
			{
				taskId: task.id,
				error: exit.error ?? `exit ${exit.code ?? exit.signal ?? "unknown"}`,
				...auth,
			},
			FINAL_RETRY_MS,
		);
		return exit.code && exit.code !== 0 ? exit.code : 1;
	} finally {
		closed = true;
		if (ownClient) client.close?.();
	}
}
