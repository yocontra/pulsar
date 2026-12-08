import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import type { Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DaemonClient } from "../src/client.ts";
import { Daemon } from "../src/daemon.ts";
import { DaemonLock, serviceClaim } from "../src/daemon-lock.ts";
import {
	isPipe,
	socketFileBase,
	socketPathFor,
	stateDir,
} from "../src/paths.ts";
import { PROTOCOL_VERSION } from "../src/types.ts";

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

	test("diagnostic: DaemonClient RPC error responses arrive fast on pipe/socket", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pulsar-pipe-diag-"));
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
		const trace: string[] = [];
		try {
			expect(await daemon.start()).toBe(true);
			await client.connect(false);
			const sock = (client as unknown as { socket: Socket | null }).socket;
			sock?.on("data", (d) =>
				trace.push(`data:${JSON.stringify(d.toString())}`),
			);
			sock?.on("close", () => trace.push("close"));
			await client.call(
				"hello",
				{ protocol: PROTOCOL_VERSION, registration: { role: "cli" } },
				2000,
			);
			for (let i = 0; i < 3; i++) {
				const t0 = Date.now();
				let caught: unknown = null;
				try {
					await client.call("shutdown", {}, 2000);
				} catch (e) {
					caught = e;
				}
				trace.push(
					`try-${i}(${Date.now() - t0}ms): ${(caught as Error)?.message}`,
				);
				if (!(caught instanceof Error) || !/service/.test(caught.message)) {
					throw new Error(`try/catch failed: ${trace.join(" | ")}`);
				}
			}
			await expect(client.call("shutdown", {}, 2000)).rejects.toThrow(
				/service/,
			);
			expect(
				(await client.call<{ version: string }>("status", {}, 2000)).version,
			).toBeString();
		} catch (e) {
			throw new Error(`${(e as Error).message}\ntrace: ${trace.join(" | ")}`);
		} finally {
			client.close();
			await daemon.stop();
			if (prev === undefined) delete process.env.PULSAR_HOME;
			else process.env.PULSAR_HOME = prev;
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
