import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Daemon } from "../src/daemon.ts";
import { driverFor } from "../src/harnesses/index.ts";
import { socketPathFor } from "../src/paths.ts";
import type { PublicAgent } from "../src/types.ts";
import {
	agentClient,
	operator,
	registration,
	restoreEnv,
	roundTrip,
	until,
} from "./helpers.ts";

const claudeDir = mkdtempSync(join(tmpdir(), "pulsar-claude-"));
const home = mkdtempSync(join(tmpdir(), "pulsar-test-"));
const sessions = join(claudeDir, "sessions");
mkdirSync(sessions);
const record = (status: string, name = "sweep-apparish") =>
	writeFileSync(
		join(sessions, `${process.pid}.json`),
		JSON.stringify({
			pid: process.pid,
			sessionId: "fake-claude-1",
			cwd: "/tmp",
			name,
			status,
		}),
	);

let daemon: Daemon;
const prev = {
	CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR,
	PULSAR_HOME: process.env.PULSAR_HOME,
};
const scan = driverFor("claude")!.scan!;
const scanEvery = scan.intervalMs;
const closers: Array<{ close: () => void }> = [];

beforeAll(async () => {
	process.env.CLAUDE_CONFIG_DIR = claudeDir;
	process.env.PULSAR_HOME = home;
	record("busy");
	scan.intervalMs = 100;
	daemon = new Daemon({
		socket: socketPathFor(home),
		db: join(home, "pulsar.db"),
		scan: true,
	});
	await daemon.start();
});
afterAll(async () => {
	for (const c of closers) c.close();
	await daemon.stop();
	scan.intervalMs = scanEvery;
	for (const [k, v] of Object.entries(prev)) restoreEnv(k, v);
	rmSync(claudeDir, { recursive: true, force: true });
	rmSync(home, { recursive: true, force: true });
});

describe("Claude scanner", () => {
	test("discovers named session, fires wait idle:<agent>, and follows renames", async () => {
		await until(
			() => daemon.live().some((a) => a.id === "claude:fake-claude-1"),
			6000,
		);
		const op = await operator();
		const waiter = await agentClient(registration());
		closers.push(op, waiter.client);
		expect(
			(await op.call<PublicAgent[]>("list", { selector: "sweep*" })).map(
				(a) => a.name,
			),
		).toEqual(["sweep-apparish"]);

		const pending = waiter.client.call<{ event: string }>(
			"wait",
			{ for: "idle:agent:sweep-apparish", timeoutSeconds: 15 },
			20_000,
		);
		await roundTrip(waiter.client);
		record("idle");
		expect((await pending).event).toBe("idle");

		record("idle", "sweep-renamed");
		await until(
			() => daemon.live().some((a) => a.name === "sweep-renamed"),
			6000,
		);
	}, 20_000);
});
