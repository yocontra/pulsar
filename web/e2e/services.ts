import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { closeSync, mkdirSync, openSync, readFileSync, rmSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { defineService, type Reporter } from "e2e";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
export const LOG_DIR = fileURLToPath(new URL("../e2e-logs/", import.meta.url));
const READY_MS = 30_000;

export const DESKTOP_VIEWPORT = { width: 1440, height: 900 } as const;
export const PHONE_VIEWPORT = { width: 412, height: 915 } as const;
export const IOS_VIEWPORT = { width: 375, height: 812 } as const;
export const REAL_PHONE_VIEWPORT = { width: 390, height: 844 } as const;

export const PIXEL_7_UA =
	"Mozilla/5.0 (Linux; Android 14; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36";
export const IPHONE_13_MINI_UA =
	"Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1";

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

export function ensurePortEnv(name: string): number {
	if (!process.env[name]) process.env[name] = String(freePort());
	return Number(process.env[name]);
}

function logFile(name: string): string {
	mkdirSync(LOG_DIR, { recursive: true });
	return `${LOG_DIR}${name}.log`;
}

export function tailFile(file: string, lines = 60): string {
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

interface SpawnedSpec {
	name: string;
	script: string;
	port: number;
	env: Record<string, string>;
	readyLine?: string;
	controlPort?: number;
}

async function spawnServer(spec: SpawnedSpec, signal?: AbortSignal) {
	const log = logFile(spec.name);
	const out = openSync(log, "w");
	const token = randomUUID();
	const child: ChildProcess = spawn("bun", [spec.script], {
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
		child.once("exit", (code, sig) => {
			exited = sig ?? `code ${code}`;
			resolve();
		}),
	);
	const fail = (why: string) =>
		new Error(`${spec.name} server ${why}; log:\n${tailFile(log, 40)}`);
	const stop = async () => {
		if (exited) return;
		child.kill("SIGTERM");
		const kill = setTimeout(() => child.kill("SIGKILL"), 5000);
		await done;
		clearTimeout(kill);
	};
	const deadline = Date.now() + READY_MS;
	for (;;) {
		if (signal?.aborted) {
			await stop();
			throw new Error(`${spec.name} server startup cancelled`);
		}
		if (exited) throw fail(`exited (${exited}) before it was ready`);
		const hello = await getJson(`http://127.0.0.1:${spec.port}/api/v1/hello`);
		if (hello) {
			let ours = false;
			if (spec.controlPort) {
				const id = await getJson(
					`http://127.0.0.1:${spec.controlPort}/e2e-identity`,
				);
				if (id) {
					if (id.token !== token || hello.machineId !== id.machineId) {
						await stop();
						throw fail(`port ${spec.port} is held by another process`);
					}
					ours = true;
				}
			} else if (hello.e2eToken !== token) {
				await stop();
				throw fail(`port ${spec.port} is held by another process`);
			} else {
				ours = true;
			}
			if (
				ours &&
				(!spec.readyLine || readFileSync(log, "utf8").includes(spec.readyLine))
			)
				return stop;
		}
		if (Date.now() > deadline) {
			await stop();
			throw fail(`was not ready in ${READY_MS / 1000} s`);
		}
		await new Promise((r) => setTimeout(r, 25));
	}
}

export interface MockServiceValue {
	readonly url: string;
	readonly port: number;
	resetIfDirty(): Promise<void>;
	forceRestart(): Promise<void>;
}

export const mockService = defineService<MockServiceValue>({
	startupTimeout: 45_000,
	shutdownTimeout: 15_000,
	async *start({ signal }) {
		const port = ensurePortEnv("PULSAR_MOCK_PORT");
		const startOne = () =>
			spawnServer(
				{
					name: "mock",
					script: "web/mock/server.ts",
					port,
					env: {
						PULSAR_MOCK_PORT: String(port),
						PULSAR_MOCK_STEADY: "1",
						PULSAR_MOCK_LIVE: "0",
					},
				},
				signal,
			);
		let stop = await startOne();
		let restarting: Promise<void> | null = null;
		const restart = async () => {
			if (restarting) return restarting;
			restarting = (async () => {
				await stop();
				stop = await startOne();
			})().finally(() => {
				restarting = null;
			});
			return restarting;
		};
		try {
			yield {
				url: `http://127.0.0.1:${port}`,
				port,
				resetIfDirty: async () => {
					const hello = await getJson(`http://127.0.0.1:${port}/api/v1/hello`);
					if (hello?.e2eDirty !== false) await restart();
				},
				forceRestart: restart,
			};
		} finally {
			await stop();
		}
	},
});

export interface RealServiceValue {
	readonly url: string;
	readonly port: number;
	readonly controlUrl: string;
	readonly tlsUrl: string;
}

export const realService = defineService<RealServiceValue>({
	startupTimeout: 45_000,
	shutdownTimeout: 15_000,
	async *start({ signal }) {
		const port = ensurePortEnv("PULSAR_REAL_PORT");
		const controlPort = ensurePortEnv("PULSAR_REAL_CONTROL_PORT");
		const tlsPort = ensurePortEnv("PULSAR_REAL_TLS_PORT");
		const stop = await spawnServer(
			{
				name: "real",
				script: "web/e2e/real/daemon.ts",
				port,
				controlPort,
				readyLine: "real daemon: app",
				env: {
					PULSAR_REAL_PORT: String(port),
					PULSAR_REAL_CONTROL_PORT: String(controlPort),
					PULSAR_REAL_TLS_PORT: String(tlsPort),
					PULSAR_NATIVE_PRESENCE: "off",
					SHELL: "/bin/sh",
				},
			},
			signal,
		);
		try {
			yield {
				url: `http://127.0.0.1:${port}`,
				port,
				controlUrl: `http://127.0.0.1:${controlPort}`,
				tlsUrl: `https://localhost:${tlsPort}`,
			};
		} finally {
			await stop();
		}
	},
});

export function clearServerLog(name: string) {
	rmSync(logFile(name), { force: true });
}

export function serverLogReporter(name: string, lines = 60): Reporter {
	return {
		name: `${name}-server-log`,
		async onRunFinished(run) {
			if (run.status === "passed") return;
			const file = logFile(name);
			process.stderr.write(
				`\n--- last ${lines} lines of ${file} ---\n${tailFile(file, lines) || "(empty)"}\n--- end of server log ---\n`,
			);
		},
	};
}
