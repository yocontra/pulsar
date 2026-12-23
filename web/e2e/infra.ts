import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
	closeSync,
	mkdirSync,
	openSync,
	readdirSync,
	readFileSync,
	rmSync,
} from "node:fs";
import { fileURLToPath } from "node:url";

export function runPort(name: string): number {
	if (!process.env[name]) process.env[name] = String(freePort());
	return Number(process.env[name]);
}

function freePort(): number {
	const out = execFileSync(
		process.execPath,
		[
			"-e",
			"const s=require('net').createServer();s.listen(0,'127.0.0.1',()=>{process.stdout.write(String(s.address().port));s.close()})",
		],
		{ encoding: "utf8" },
	);
	const port = Number(out);
	if (!Number.isInteger(port) || port <= 0)
		throw new Error(`could not find a free port (${out})`);
	return port;
}

// scripts/e2e-shard.ts runs several Playwright processes at once.
const LANE = process.env.PULSAR_E2E_LANE;
export const LOG_DIR = fileURLToPath(
	new URL(LANE ? `../e2e-logs/lane-${LANE}/` : "../e2e-logs/", import.meta.url),
);

export function workerLogs(name: string): string[] {
	mkdirSync(LOG_DIR, { recursive: true });
	const re = new RegExp(`^${name}-w\\d+\\.log$`);
	return readdirSync(LOG_DIR)
		.filter((f) => re.test(f))
		.sort();
}

export function clearWorkerLogs(name: string) {
	for (const f of workerLogs(name)) rmSync(`${LOG_DIR}${f}`, { force: true });
}

export function serverLog(name: string): string {
	mkdirSync(LOG_DIR, { recursive: true });
	return `${LOG_DIR}${name}.log`;
}

export const sh = (s: string) => `'${s.replace(/'/g, "'\\''")}'`;

export const IN_WORKER = process.env.TEST_WORKER_INDEX !== undefined;

export function workerPort(name: string): number {
	if (!IN_WORKER) return 0;
	process.env[name] = String(freePort());
	return Number(process.env[name]);
}

export function e2eWorkers(): number | string {
	const env = process.env.PULSAR_E2E_WORKERS?.trim();
	if (!env) return process.env.CI ? "100%" : "50%";
	return /^\d+$/.test(env) ? Number(env) : env;
}

export interface ServerSpec {
	name: string;
	script: string;
	portEnv: string;
	env?: Record<string, string>;
	readyLine?: string;
	identity?: { controlPortEnv: string };
}

export interface E2EWorkerOptions {
	server: ServerSpec | null;
}

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const READY_MS = 30_000;

export async function startServer(
	spec: ServerSpec,
	worker: number,
): Promise<() => Promise<void>> {
	const port = Number(process.env[spec.portEnv]);
	if (!port) throw new Error(`${spec.portEnv} is not set in this worker`);
	const log = serverLog(`${spec.name}-w${worker}`);
	const out = openSync(log, "w");
	const token = randomUUID();
	const child = spawn("bun", [spec.script], {
		cwd: ROOT,
		env: {
			...process.env,
			...spec.env,
			PULSAR_E2E_PIPE: "1",
			PULSAR_E2E_TOKEN: token,
		},
		stdio: ["pipe", out, out],
	});
	closeSync(out);
	let exited: string | null = null;
	const done = new Promise<void>((resolve) =>
		child.once("exit", (code, signal) => {
			exited = signal ?? `code ${code}`;
			resolve();
		}),
	);
	const fail = (why: string) =>
		new Error(
			`${spec.name} server (worker ${worker}) ${why}; log:\n${tail(log)}`,
		);
	const deadline = Date.now() + READY_MS;
	for (;;) {
		if (exited) throw fail(`exited (${exited}) before it was ready`);
		const up = await check(spec, port, log, token);
		if (up === "other") {
			child.kill("SIGKILL");
			throw fail(
				`is not the server answering on port ${port}: another process holds the port`,
			);
		}
		if (up === "ours") break;
		if (Date.now() > deadline) {
			child.kill("SIGKILL");
			throw fail(`was not ready in ${READY_MS / 1000} s`);
		}
		await new Promise((r) => setTimeout(r, 25));
	}
	return async () => {
		if (exited) return;
		child.kill("SIGTERM");
		const kill = setTimeout(() => child.kill("SIGKILL"), 5000);
		await done;
		clearTimeout(kill);
	};
}

/** True when a request changed the state of this worker's mock server. */
export async function serverDirty(spec: ServerSpec): Promise<boolean> {
	const port = Number(process.env[spec.portEnv]);
	const hello = await getJson(`http://127.0.0.1:${port}/api/v1/hello`);
	return hello?.e2eDirty !== false;
}

async function check(
	spec: ServerSpec,
	port: number,
	log: string,
	token: string,
): Promise<"ours" | "other" | null> {
	const hello = await getJson(`http://127.0.0.1:${port}/api/v1/hello`);
	if (!hello) return null;
	if (spec.identity) {
		const control = Number(process.env[spec.identity.controlPortEnv]);
		const id = await getJson(`http://127.0.0.1:${control}/e2e-identity`);
		if (!id) return null;
		if (id.token !== token || hello.machineId !== id.machineId) return "other";
	} else if (hello.e2eToken !== token) return "other";
	if (spec.readyLine && !readFileSync(log, "utf8").includes(spec.readyLine))
		return null;
	return "ours";
}

async function getJson(url: string): Promise<Record<string, unknown> | null> {
	try {
		const res = await fetch(url, { signal: AbortSignal.timeout(2000) });
		if (!res.ok) return null;
		const body = (await res.json()) as unknown;
		return body && typeof body === "object"
			? (body as Record<string, unknown>)
			: null;
	} catch {
		return null;
	}
}

function tail(file: string, lines = 40): string {
	try {
		return readFileSync(file, "utf8")
			.trimEnd()
			.split("\n")
			.slice(-lines)
			.join("\n");
	} catch {
		return "(no log)";
	}
}
