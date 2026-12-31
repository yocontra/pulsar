import { afterAll, describe, expect, test } from "bun:test";
import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { connect, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { maySpawn, SPAWN_GAP_MS } from "../src/client.ts";
import { socketFileBase, socketPathFor } from "../src/paths.ts";
import { processStart } from "../src/processes.ts";
import { MAX_RETIRED } from "../src/service/sessions.ts";
import { MAX_CONNECTIONS } from "../src/transport/socket.ts";
import { builtCli, childEnv } from "./helpers.ts";

const node = execFileSync("node", ["-p", "process.execPath"], {
	encoding: "utf8",
}).trim();
const children: ChildProcess[] = [];
const dirs: string[] = [];
const open: Socket[] = [];

afterAll(async () => {
	for (const s of open) s.destroy();
	await Promise.all(
		children
			.filter((c) => c.exitCode === null)
			.map(
				(c) =>
					new Promise<void>((r) => {
						c.once("exit", () => r());
						c.kill("SIGKILL");
					}),
			),
	);
	for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

async function daemon() {
	const dir = mkdtempSync(join(tmpdir(), "pulsar-out-"));
	dirs.push(dir);
	const state = join(dir, "state");
	mkdirSync(join(dir, "home"));
	mkdirSync(state, { mode: 0o700 });
	children.push(
		spawn(node, [builtCli(), "daemon"], {
			env: childEnv({
				HOME: join(dir, "home"),
				PULSAR_HOME: state,
				PULSAR_INSTALL_ROOT: join(dir, "install"),
				PULSAR_NO_MESH: "1",
				PULSAR_NO_SCAN: "1",
			}),
			stdio: "ignore",
		}),
	);
	const sock = socketPathFor(state);
	for (
		let i = 0;
		i < 250 && (await rpc(sock, "status", {}).catch(() => null)) === null;
		i++
	)
		await new Promise((r) => setTimeout(r, 100));
	return sock;
}

function raw(path: string): Promise<{
	socket: Socket;
	call: (m: string, p: unknown) => Promise<Record<string, unknown>>;
	closed: Promise<void>;
}> {
	return new Promise((resolve, reject) => {
		const socket = connect(path);
		open.push(socket);
		let buf = "";
		let next = 1;
		const waiting = new Map<number, (f: Record<string, unknown>) => void>();
		socket.setEncoding("utf8");
		socket.on("data", (d: string) => {
			buf += d;
			for (let nl = buf.indexOf("\n"); nl !== -1; nl = buf.indexOf("\n")) {
				const f = JSON.parse(buf.slice(0, nl)) as Record<string, unknown>;
				buf = buf.slice(nl + 1);
				waiting.get(f.id as number)?.(f);
				waiting.delete(f.id as number);
			}
		});
		const closed = new Promise<void>((r) => socket.once("close", () => r()));
		socket.on("error", () => {});
		socket.once("connect", () =>
			resolve({
				socket,
				closed,
				call: (method, params) =>
					new Promise((res) => {
						const id = next++;
						waiting.set(id, res);
						socket.write(`${JSON.stringify({ id, method, params })}\n`);
					}),
			}),
		);
		socket.once("error", reject);
	});
}

async function rpc(path: string, method: string, params: unknown) {
	const c = await raw(path);
	try {
		return await c.call(method, params);
	} finally {
		c.socket.destroy();
	}
}

const helloAs = (
	pid: number,
	sessionId = "omp-session-1",
	role: "extension" | "mcp" = "extension",
) => ({
	protocol: 1,
	version: "1.4.0",
	registration: {
		harness: "omp",
		sessionId,
		pid,
		cwd: "/tmp/work",
		project: "work",
		branch: "main",
		tags: [],
		role,
	},
});

describe("connection outage and spawn throttling", () => {
	test("extension reconnects 300x, multi-session PID, protocol_too_new, and MAX_CONNECTIONS cap", async () => {
		const sock = await daemon();
		const mcp = await raw(sock);
		expect(
			(await mcp.call("hello", helloAs(process.pid, "omp-session-1", "mcp")))
				.error,
		).toBeUndefined();
		const leaked = [];
		for (let i = 0; i < 300; i++) {
			const c = await raw(sock);
			expect(
				(await c.call("hello", helloAs(process.pid))).error,
			).toBeUndefined();
			leaked.push(c);
		}
		await new Promise((r) => setTimeout(r, 300));
		expect(
			leaked.filter((c) => !c.socket.destroyed).length,
		).toBeLessThanOrEqual(1 + MAX_RETIRED);
		expect([leaked.at(-1)!.socket.destroyed, mcp.socket.destroyed]).toEqual([
			false,
			false,
		]);
		expect((await rpc(sock, "status", {})).result).toBeTruthy();
		for (const c of [...leaked, mcp]) c.socket.destroy();

		const bad = await raw(sock);
		expect(
			((await bad.call("hello", { protocol: 999 })).error as { code: string })
				.code,
		).toBe("protocol_too_new");
		expect(
			await Promise.race([
				bad.closed.then(() => true),
				new Promise((r) => setTimeout(() => r(false), 2000)),
			]),
		).toBe(true);

		const held = [];
		for (let i = 0; i < MAX_CONNECTIONS; i++) {
			const c = await raw(sock);
			held.push(c);
			if (i % 64 === 63) await c.call("status", {});
		}
		const over = await raw(sock);
		expect(
			((await over.call("status", {})).error as { code: string }).code,
		).toBe("too_many_connections");
		for (const c of held) c.socket.destroy();
		await new Promise((r) => setTimeout(r, 300));
		expect((await rpc(sock, "status", {})).result).toBeTruthy();
	}, 90_000);

	test("maySpawn throttles bursts and respects live lock", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pulsar-spawn-"));
		dirs.push(dir);
		const sock = socketPathFor(dir);
		const base = socketFileBase(sock);
		mkdirSync(dirname(base), { recursive: true });
		const t = Date.now() + 10 * SPAWN_GAP_MS;
		writeFileSync(
			`${base}.lock`,
			`${process.ppid}\n${(await processStart(process.ppid)) ?? ""}\n`,
		);
		expect(await maySpawn(sock, t)).toBe(false);
		rmSync(`${base}.lock`);
		writeFileSync(`${base}.spawn`, "");
		expect([
			await maySpawn(sock, Date.now()),
			await maySpawn(sock, t),
			await maySpawn(sock, t + 10),
		]).toEqual([false, true, false]);
	});

	test("a command right after a daemon start waits for the gap and starts a new one", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pulsar-gap-"));
		dirs.push(dir);
		const state = join(dir, "state");
		mkdirSync(join(dir, "home"));
		mkdirSync(state, { mode: 0o700 });
		const base = socketFileBase(socketPathFor(state));
		mkdirSync(dirname(base), { recursive: true, mode: 0o700 });
		writeFileSync(`${base}.spawn`, "");
		const run = (...args: string[]) =>
			execFileSync(node, [builtCli(), ...args], {
				encoding: "utf8",
				env: childEnv({
					HOME: join(dir, "home"),
					PULSAR_HOME: state,
					PULSAR_INSTALL_ROOT: join(dir, "install"),
					PULSAR_NO_MESH: "1",
					PULSAR_NO_SCAN: "1",
					PULSAR_HTTP_PORT: String(20_000 + (process.pid % 20_000)),
				}),
			});
		try {
			expect(run("ls", "--json")).toContain("[");
		} finally {
			run("stop");
		}
	}, 30_000);
});
