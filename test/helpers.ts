import { execFileSync } from "node:child_process";
import {
	chmodSync,
	existsSync,
	mkdtempSync,
	readdirSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { DaemonClient } from "../src/client.ts";
import { Daemon, type DaemonOptions } from "../src/daemon.ts";
import { socketPathFor } from "../src/paths.ts";
import type {
	DeliveredMessage,
	PublicAgent,
	Registration,
} from "../src/types.ts";
import { PROTOCOL_VERSION } from "../src/types.ts";

export function restoreEnv(name: string, value: string | undefined) {
	if (value === undefined) delete process.env[name];
	else process.env[name] = value;
}

/**
 * Windows keeps a folder busy until each child process has closed. The folder
 * is in the temporary directory, so one that stays busy is not a test failure.
 */
export function removeTemp(dir: string) {
	try {
		rmSync(dir, {
			recursive: true,
			force: true,
			maxRetries: 20,
			retryDelay: 50,
		});
	} catch (e) {
		const { code } = e as NodeJS.ErrnoException;
		if (process.platform !== "win32" || code !== "EBUSY") throw e;
	}
}

export async function startDaemon(opts: DaemonOptions = {}) {
	const home = mkdtempSync(join(tmpdir(), "pulsar-test-"));
	const previous = process.env.PULSAR_HOME;
	process.env.PULSAR_HOME = home;
	const cleanup = () => {
		restoreEnv("PULSAR_HOME", previous);
		removeTemp(home);
	};
	try {
		const daemon = new Daemon({
			socket: socketPathFor(home),
			db: join(home, "pulsar.db"),
			scan: false,
			remote: { mode: "off" },
			...opts,
		});
		if (!(await daemon.start())) throw new Error("daemon did not start");
		return { daemon, home, cleanup };
	} catch (error) {
		cleanup();
		throw error;
	}
}

let pidCounter = 900_000;

export function registration(over: Partial<Registration> = {}): Registration {
	return {
		harness: "pi",
		sessionId: null,
		pid: null,
		cwd: "/tmp/apparish",
		project: "apparish",
		branch: "main",
		tags: ["harness:pi", "project:apparish", "branch:main"],
		role: "extension",
		...over,
		...(over.sessionId === undefined && over.pid === undefined
			? { sessionId: `s${pidCounter++}` }
			: {}),
	};
}

export async function agentClient(reg: Registration) {
	const client = new DaemonClient();
	await client.connect(false);
	const hello = await client.call<{ agent: PublicAgent }>("hello", {
		protocol: PROTOCOL_VERSION,
		registration: reg,
	});
	const pushes: Array<{ message: DeliveredMessage; text: string }> = [];
	const events: DeliveredMessage[] = [];
	client.on("push", (d) =>
		pushes.push(d as { message: DeliveredMessage; text: string }),
	);
	client.on("message", (d) => events.push(d as DeliveredMessage));
	return { client, agent: hello.agent, pushes, events };
}

export async function operator() {
	const client = new DaemonClient();
	await client.connect(false);
	await client.call("hello", {
		protocol: PROTOCOL_VERSION,
		registration: { role: "cli" },
	});
	return client;
}

export async function roundTrip(client: DaemonClient) {
	await client.call("status");
}

export async function until(
	check: () => boolean | Promise<boolean>,
	ms = process.platform === "win32" ? 5000 : 2000,
	stepMs = 10,
) {
	const end = Date.now() + ms;
	while (Date.now() < end) {
		if (await check()) return;
		await new Promise((r) => setTimeout(r, stepMs));
	}
	throw new Error("condition not met in time");
}

function newestMtime(dir: string): number {
	let newest = 0;
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		const p = join(dir, entry.name);
		newest = Math.max(
			newest,
			entry.isDirectory() ? newestMtime(p) : statSync(p).mtimeMs,
		);
	}
	return newest;
}

export function builtCli(): string {
	const root = join(import.meta.dir, "..");
	const cli = join(root, "dist", "cli.js");
	const stale =
		!existsSync(cli) ||
		statSync(cli).mtimeMs < newestMtime(join(root, "src")) ||
		statSync(cli).mtimeMs < statSync(join(root, "package.json")).mtimeMs;
	if (stale) {
		execFileSync(
			"bun",
			[
				"build",
				"src/cli.ts",
				"src/extension.ts",
				"--target=node",
				"--format=esm",
				"--splitting",
				"--outdir",
				"dist",
			],
			{ cwd: root, stdio: "ignore" },
		);
		chmodSync(cli, 0o755);
	}
	return cli;
}

const WIN_STRIP_ENV =
	/^(?:PATH|HOME|USERPROFILE|PULSAR_.*|XDG_.*|CLAUDE_.*|CODEX_.*|ANTIGRAVITY_.*|PI_.*|OMP_.*|OPENCODE_.*|CURSOR_.*|DIRAC_.*|KIMI_.*|QWEN_.*|VIBE_.*|GH_.*|GIT_.*|NODE_EXTRA_CA_CERTS|NO_COLOR|TZ|LC_.*|LANG)$/i;

export function childEnv(
	env: Record<string, string>,
	pathDirs: string[] = [],
): Record<string, string> {
	if (process.platform !== "win32")
		return { PATH: [...pathDirs, "/usr/bin", "/bin"].join(":"), ...env };
	const out: Record<string, string> = {};
	for (const [k, v] of Object.entries(process.env)) {
		if (v !== undefined && !WIN_STRIP_ENV.test(k)) out[k] = v;
	}
	out.PATH = [...pathDirs, process.env.PATH ?? ""]
		.filter(Boolean)
		.join(delimiter);
	if (env.HOME && !env.USERPROFILE) out.USERPROFILE = env.HOME;
	return { ...out, ...env };
}

export async function rejectionOf(p: Promise<unknown>): Promise<Error> {
	try {
		await p;
	} catch (e) {
		return e as Error;
	}
	throw new Error("expected promise to reject, but it resolved");
}

export async function errorCodeOf<T extends string | null = string>(
	p: Promise<unknown>,
	resolved: T = "ok" as T,
): Promise<string | T> {
	try {
		await p;
		return resolved;
	} catch (e) {
		return (
			(e as { code?: string }).code ??
			(e instanceof Error ? e.message : String(e))
		);
	}
}

export async function withTempDir<T>(
	prefix: string,
	fn: (dir: string) => T | Promise<T>,
): Promise<T> {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	try {
		return await fn(dir);
	} finally {
		removeTemp(dir);
	}
}

export async function withEnv<T>(
	vars: Record<string, string | undefined>,
	fn: () => T | Promise<T>,
): Promise<T> {
	const saved = new Map<string, string | undefined>();
	for (const [k, v] of Object.entries(vars)) {
		saved.set(k, process.env[k]);
		restoreEnv(k, v);
	}
	try {
		return await fn();
	} finally {
		for (const [k, v] of saved) restoreEnv(k, v);
	}
}

export async function withDaemon<T>(
	optsOrFn:
		| DaemonOptions
		| ((ctx: { daemon: Daemon; home: string }) => T | Promise<T>),
	maybeFn?: (ctx: { daemon: Daemon; home: string }) => T | Promise<T>,
): Promise<T> {
	const opts = typeof optsOrFn === "function" ? {} : optsOrFn;
	const fn = typeof optsOrFn === "function" ? optsOrFn : maybeFn!;
	const { daemon, home, cleanup } = await startDaemon(opts);
	try {
		return await fn({ daemon, home });
	} finally {
		await daemon.stop();
		cleanup();
	}
}

export function writeFakeBin(dir: string, name: string, body: string): string {
	const path = join(dir, name);
	writeFileSync(path, body);
	chmodSync(path, 0o755);
	return path;
}
