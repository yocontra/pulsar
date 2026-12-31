import { spawn } from "node:child_process";
import { access, readFile, realpath } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Daemon, DaemonLock } from "./daemon.ts";
import { serviceClaim } from "./daemon-lock.ts";
import { fullGc } from "./gc.ts";
import { daemonRuntimeFlags } from "./lazy.ts";
import { daemonLog, flushLog } from "./log.ts";
import {
	checkedSocketPath,
	currentCli,
	ensureStateDir,
	socketFileBase,
} from "./paths.ts";
import { serviceInstalledAsync } from "./setup/service.ts";
import { writeFileAtomic } from "./util.ts";
import { VERSION } from "./version.ts";
import { newer } from "./version-skew.ts";

const GC_EVERY_MS = 5 * 60_000;

const log = daemonLog;

const STOP_WAITS_FOR_START_MS = 5_000;

async function exit(code: number): Promise<never> {
	await flushLog();
	process.exit(code);
}

export async function runDaemon(opts: { service?: boolean } = {}) {
	const service = opts.service ?? false;
	await ensureStateDir();
	const socket = await checkedSocketPath();
	const claim = serviceClaim(socket);
	if (service) await claim.acquire();
	const leave = async (code: number): Promise<never> => {
		if (service) await claim.release();
		return exit(code);
	};
	if (!service && (await claim.heldByLive())) {
		await logBurst(
			`daemon ${VERSION}: the background service is running or starting; not running on demand`,
		);
		await exit(0);
	}
	if (!service && (await deferToService())) await exit(0);
	if (!service && (await handOffToNewer())) await exit(0);
	const lock = new DaemonLock(socket);
	let locked = await lock.acquire();
	if (!locked && service)
		locked = await serviceTakeOver(
			() => lock.acquire(),
			() => lock.holder(),
			leave,
		);
	if (!locked) await exit(0);
	const daemon = new Daemon({ serviceMode: service, lock });
	let starting: Promise<unknown> = Promise.resolve();
	const start = () => {
		const run = daemon.start();
		starting = run.catch(() => {});
		return run;
	};
	const stop = async (why: string, code = 0) => {
		log(`daemon stopping: ${why}`);
		await Promise.race([
			starting,
			new Promise((r) => setTimeout(r, STOP_WAITS_FOR_START_MS).unref()),
		]);
		await daemon.stop();
		await leave(code);
	};
	// Before the start: the socket answers before the start returns, and an
	// unhandled signal then ends the daemon without its cleanup.
	process.on("SIGTERM", () => void stop("SIGTERM"));
	process.on("SIGINT", () => void stop("SIGINT"));
	process.on("SIGHUP", () => void stop("SIGHUP", service ? 1 : 0));
	let started = await start();
	if (!started && service)
		started = await serviceTakeOver(start, async () => null, leave);
	if (!started) await exit(0);
	log(
		`daemon ${VERSION} started (pid ${process.pid}${service ? ", service mode" : ""})`,
	);
	daemon.onOrphan = () => {
		log("daemon exiting: another daemon owns the socket");
		void leave(service ? 1 : 0);
	};
	process.on("uncaughtException", (e) => {
		log(`uncaught: ${e.stack ?? e.message}`);
		void daemon.stop().finally(() => leave(1));
	});
	process.on("unhandledRejection", (e) => log(`unhandled: ${String(e)}`));
	if (!service) {
		setInterval(() => {
			if (daemon.idleTooLong()) void stop("idle");
		}, 60_000).unref();
		retryService();
	}
	setInterval(() => fullGc(false, false), GC_EVERY_MS).unref();
	await new Promise(() => {});
}

const SERVICE_RETRY_MS = 60_000;

function retryService() {
	let lastWhy: string | null = null;
	setInterval(async () => {
		if (!(await serviceInstalledAsync())) return;
		const { serviceEnv, startService } = await import("./setup/service.ts");
		const r = await startService(serviceEnv());
		if (r.ok || r.why === lastWhy) return;
		lastWhy = r.why;
		log(
			`daemon ${VERSION}: the background service still did not start: ${r.why}`,
		);
	}, SERVICE_RETRY_MS).unref();
}

async function deferToService(): Promise<boolean> {
	if (!(await serviceInstalledAsync())) return false;
	const { serviceEnv, startService } = await import("./setup/service.ts");
	const r = await startService(serviceEnv());
	if (r.ok) {
		await logBurst(`daemon ${VERSION}: started the background service instead`);
		return true;
	}
	log(
		`daemon ${VERSION}: the background service did not start (${r.why}); running on demand`,
	);
	return false;
}

async function logBurst(line: string) {
	const stamp = `${socketFileBase(await checkedSocketPath())}.defer`;
	const now = Date.now();
	let first = 0;
	let count = 0;
	try {
		({ first, count } = JSON.parse(await readFile(stamp, "utf8")) as {
			first: number;
			count: number;
		});
	} catch {}
	try {
		if (now - first < 60_000) {
			await writeFileAtomic(stamp, JSON.stringify({ first, count: count + 1 }));
			return;
		}
		await writeFileAtomic(stamp, JSON.stringify({ first: now, count: 0 }));
	} catch {}
	log(
		count > 0 ? `${line} (and ${count} more times in the last minute)` : line,
	);
}

const TAKEOVER_MS = 60_000;

async function serviceTakeOver(
	claim: () => Promise<boolean>,
	holder: () => Promise<number | null>,
	leave: (code: number) => Promise<never>,
): Promise<boolean> {
	const r = await takeOver(claim, holder);
	if (r === "claimed") return true;
	if (r === "refused") {
		log(
			`daemon ${VERSION} (service): another service daemon serves this machine`,
		);
		return leave(0);
	}
	log(
		`daemon ${VERSION} (service): could not take the socket in ${TAKEOVER_MS / 1000} s; exiting so the service manager starts it again`,
	);
	return leave(1);
}

export async function takeOver(
	claim: () => Promise<boolean>,
	holder: () => Promise<number | null>,
	opts: { timeoutMs?: number; pollMs?: number } = {},
): Promise<"claimed" | "refused" | "failed"> {
	const deadline = Date.now() + (opts.timeoutMs ?? TAKEOVER_MS);
	const pollMs = opts.pollMs ?? (process.platform === "win32" ? 250 : 100);
	let busy: string | null = null;
	while (Date.now() < deadline) {
		if (await claim()) return "claimed";
		const was = await holder();
		const asked = await askToStop();
		if (asked === "refused") return "refused";
		if (asked !== "stopped" && asked !== busy) {
			busy = asked;
			log(`daemon ${VERSION} (service): socket busy: ${asked}`);
		}
		const until = Math.min(deadline, Date.now() + 5_000);
		while (Date.now() < until) {
			await new Promise((r) => setTimeout(r, pollMs));
			if (await claim()) return "claimed";
			const now = await holder();
			if (now !== null && now !== was) break;
		}
	}
	return "failed";
}

async function askToStop(): Promise<string> {
	const { DaemonClient } = await import("./client.ts");
	const { PROTOCOL_VERSION } = await import("./types.ts");
	const { RpcError } = await import("./rpc.ts");
	const client = new DaemonClient();
	try {
		await client.connect(false);
		await client.call("hello", {
			protocol: PROTOCOL_VERSION,
			version: VERSION,
			registration: { role: "cli" },
		});
		await client.call("shutdown");
		log(`daemon ${VERSION} (service): stopped the on-demand daemon`);
		return "stopped";
	} catch (e) {
		if (e instanceof RpcError && e.code === "service_mode") return "refused";
		return (e as Error).message;
	} finally {
		client.close();
	}
}

async function handOffToNewer(): Promise<boolean> {
	const installed = currentCli();
	try {
		await access(installed);
	} catch {
		return false;
	}
	try {
		if (
			(await realpath(dirname(installed))) ===
			(await realpath(dirname(fileURLToPath(import.meta.url))))
		)
			return false;
		const pkg = JSON.parse(
			await readFile(join(dirname(installed), "..", "package.json"), "utf8"),
		) as { version: string };
		if (!newer(pkg.version, VERSION)) return false;
		spawn(process.execPath, [...daemonRuntimeFlags(), installed, "daemon"], {
			detached: true,
			stdio: "ignore",
		}).unref();
		log(`daemon ${VERSION} handed off to installed ${pkg.version}`);
		return true;
	} catch {
		return false;
	}
}

export type RestartValidationResult =
	| { ok: true; entry: string }
	| { ok: false; entry: string; error: string };

/**
 * Pre-restart dry-load guard: verifies the CLI/daemon entrypoint exists, is
 * readable, parses cleanly without executing side effects, and (when requested)
 * exports expected symbols before stopping the running daemon.
 */
export async function validateRestartTarget(
	entryPath?: string,
	opts: {
		checkSyntax?: (entry: string) => Promise<void>;
		expectedExports?: readonly string[];
		verifyImport?: boolean;
	} = {},
): Promise<RestartValidationResult> {
	const entry = entryPath ?? currentCli();
	try {
		await access(entry);
	} catch (err) {
		return {
			ok: false,
			entry,
			error: `restart target not accessible: ${(err as Error).message}`,
		};
	}

	let source: string;
	try {
		source = await readFile(entry, "utf8");
	} catch (err) {
		return {
			ok: false,
			entry,
			error: `restart target unreadable: ${(err as Error).message}`,
		};
	}
	if (!source.trim()) {
		return { ok: false, entry, error: "restart target file is empty" };
	}

	try {
		const bunRuntime = (
			globalThis as {
				Bun?: {
					Transpiler: new (opts: {
						loader: "ts" | "js";
					}) => {
						transformSync(code: string): string;
					};
				};
			}
		).Bun;
		if (opts.checkSyntax) {
			await opts.checkSyntax(entry);
		} else if (bunRuntime) {
			const loader = entry.endsWith(".ts") ? "ts" : "js";
			const transpiler = new bunRuntime.Transpiler({ loader });
			transpiler.transformSync(source);
		} else {
			const { execFile } = await import("node:child_process");
			const { promisify } = await import("node:util");
			await promisify(execFile)(process.execPath, ["--check", entry], {
				timeout: 10_000,
			});
		}
	} catch (err) {
		return {
			ok: false,
			entry,
			error: `restart target failed dry-load syntax check: ${err instanceof Error ? err.message : String(err)}`,
		};
	}

	if (opts.verifyImport || opts.expectedExports?.length) {
		try {
			const { pathToFileURL } = await import("node:url");
			const mod = (await import(
				`${pathToFileURL(entry).href}?check=${Date.now()}`
			)) as Record<string, unknown>;
			for (const name of opts.expectedExports ?? []) {
				if (!(name in mod) || mod[name] === undefined) {
					return {
						ok: false,
						entry,
						error: `restart target missing expected export "${name}"`,
					};
				}
			}
		} catch (err) {
			return {
				ok: false,
				entry,
				error: `restart target failed module import check: ${err instanceof Error ? err.message : String(err)}`,
			};
		}
	}

	return { ok: true, entry };
}

export interface DetachedRestartResult {
	pid: number | undefined;
	entry: string;
	args: string[];
}

/**
 * Spawn a detached restart handover process so a restart triggered from an
 * agent shell survives the parent process / old daemon stopping mid-flight.
 */
export function spawnDetachedRestart(
	opts: {
		entry?: string;
		args?: readonly string[];
		delayMs?: number;
		cwd?: string;
		env?: NodeJS.ProcessEnv;
	} = {},
): DetachedRestartResult {
	const entry = opts.entry ?? currentCli();
	const targetArgs = [
		...daemonRuntimeFlags(),
		entry,
		...(opts.args ?? ["daemon"]),
	];
	const delayMs = Math.max(0, Math.floor(opts.delayMs ?? 0));

	const spawnArgs =
		delayMs > 0
			? [
					"--input-type=module",
					"-e",
					"const { spawn } = await import('node:child_process');" +
						"const [delayStr, cmd, ...args] = process.argv.slice(1);" +
						"await new Promise((r) => setTimeout(r, Number(delayStr) || 0));" +
						"spawn(cmd, args, { detached: true, stdio: 'ignore' }).unref();",
					String(delayMs),
					process.execPath,
					...targetArgs,
				]
			: targetArgs;
	const child = spawn(process.execPath, spawnArgs, {
		detached: true,
		stdio: "ignore",
		cwd: opts.cwd,
		env: opts.env ?? process.env,
	});
	child.unref();
	return { pid: child.pid, entry, args: targetArgs };
}
