import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DaemonLock, serviceClaim } from "../src/daemon-lock.ts";
import {
	isPipe,
	socketFileBase,
	socketPathFor,
	stateDir,
} from "../src/paths.ts";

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
});
