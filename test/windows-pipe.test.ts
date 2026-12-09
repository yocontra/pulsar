import { afterAll, describe, expect, test } from "bun:test";
import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { DaemonClient } from "../src/client.ts";
import { Daemon } from "../src/daemon.ts";
import { DaemonLock, serviceClaim } from "../src/daemon-lock.ts";
import { daemonRuntimeFlags } from "../src/lazy.ts";
import {
	isPipe,
	socketFileBase,
	socketPathFor,
	stateDir,
} from "../src/paths.ts";
import { PROTOCOL_VERSION } from "../src/types.ts";
import { childEnv, rejectionOf } from "./helpers.ts";

describe("the daemon socket on Windows (issue #2)", () => {
	const home = mkdtempSync(join(tmpdir(), "pulsar-pipe-"));
	const before = process.env.PULSAR_HOME;
	process.env.PULSAR_HOME = home;
	afterAll(() => {
		if (before === undefined) delete process.env.PULSAR_HOME;
		else process.env.PULSAR_HOME = before;
		rmSync(home, { recursive: true, force: true });
	});

	test("is a named pipe, one per state folder; elsewhere a Unix socket", () => {
		const a = socketPathFor("C:\\Users\\a\\.local\\state\\pulsar", "win32");
		expect(a).toMatch(/^\\\\\.\\pipe\\pulsar-[0-9a-f]{16}$/);
		expect(isPipe(a)).toBe(true);
		// Windows paths are case-insensitive: the same folder, the same pipe.
		expect(socketPathFor("c:\\users\\A\\.local\\state\\pulsar", "win32")).toBe(
			a,
		);
		expect(
			socketPathFor("C:\\Users\\b\\.local\\state\\pulsar", "win32"),
		).not.toBe(a);
		const unix = socketPathFor("/home/a/.local/state/pulsar", "linux");
		expect(unix).toBe(join("/home/a/.local/state/pulsar", "bus.sock"));
		expect(isPipe(unix)).toBe(false);
	});

	test("the lock, the service claim and stamps live in a temp folder named after the pipe", () => {
		const pipe = socketPathFor(stateDir(), "win32");
		const base = socketFileBase(pipe);
		// Found from the pipe alone, whatever this process's PULSAR_HOME is.
		expect(base.startsWith(join(tmpdir(), "pulsar-pipes"))).toBe(true);
		expect(new DaemonLock(pipe).path).toBe(`${base}.lock`);
		expect(serviceClaim(pipe).path).toBe(`${base}.service.lock`);
		// Unix sockets keep them beside the socket, as before.
		const sock = join(home, "bus.sock");
		expect(socketFileBase(sock)).toBe(sock);
		expect(new DaemonLock(sock).path).toBe(`${sock}.lock`);
	});

	test("a lock for a pipe can be taken and released", async () => {
		const lock = new DaemonLock(socketPathFor(stateDir(), "win32"));
		expect(await lock.acquire()).toBe(true);
		expect(await lock.holder()).toBe(process.pid);
		await lock.release();
		expect(await lock.holder()).toBeNull();
	});

	test("DaemonClient RPC error responses arrive promptly on pipe/socket", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pulsar-pipe-rpc-"));
		const prev = process.env.PULSAR_HOME;
		process.env.PULSAR_HOME = dir;
		const daemon = new Daemon({
			socket: socketPathFor(dir),
			db: join(dir, "pulsar.db"),
			scan: false,
			remote: { mode: "off" },
			serviceMode: true,
		});
		const client = new DaemonClient();
		try {
			expect(await daemon.start()).toBe(true);
			await client.connect(false);
			await client.call(
				"hello",
				{ protocol: PROTOCOL_VERSION, registration: { role: "cli" } },
				2000,
			);
			for (let i = 0; i < 3; i++) {
				const err = await rejectionOf(client.call("shutdown", {}, 2000));
				expect(err.message).toMatch(/service/);
			}
			expect(
				(await client.call<{ version: string }>("status", {}, 2000)).version,
			).toBeString();
		} finally {
			client.close();
			await daemon.stop();
			if (prev === undefined) delete process.env.PULSAR_HOME;
			else process.env.PULSAR_HOME = prev;
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("processStart resolves promptly in a Node child with childEnv and ignored stdin", async () => {
		const node = execFileSync("node", ["-p", "process.execPath"], {
			encoding: "utf8",
		}).trim();
		const mod = pathToFileURL(
			join(import.meta.dir, "../src/processes.ts"),
		).href;
		const t0 = Date.now();
		const result = await new Promise<{
			code: number | null;
			stdout: string;
			stderr: string;
		}>((resolve) => {
			const child = spawn(
				node,
				[
					...daemonRuntimeFlags(node),
					"--input-type=module",
					"-e",
					`const { processStart } = await import(${JSON.stringify(mod)}); const s = await processStart(process.pid); console.log(JSON.stringify(s));`,
				],
				{
					env: childEnv({ HOME: home }),
					stdio: ["ignore", "pipe", "pipe"],
				},
			);
			let stdout = "";
			let stderr = "";
			child.stdout.on("data", (d) => (stdout += d));
			child.stderr.on("data", (d) => (stderr += d));
			child.once("close", (code) => resolve({ code, stdout, stderr }));
		});
		expect({ ...result, elapsed: Date.now() - t0 }).toMatchObject({
			code: 0,
			stderr: "",
		});
		const start = JSON.parse(result.stdout.trim()) as string | null;
		expect(start).toBeString();
		expect(Date.now() - t0).toBeLessThan(10_000);
	});
});
