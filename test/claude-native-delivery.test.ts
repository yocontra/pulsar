import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { claude } from "../src/harnesses/claude.ts";
import type { Agent } from "../src/types.ts";
import { restoreEnv } from "./helpers.ts";

test("Claude refuses a different conversation on the same PID, including a cached socket", async () => {
	const home = await mkdtemp(join(tmpdir(), "pulsar-claude-"));
	const previous = process.env.CLAUDE_CONFIG_DIR;
	process.env.CLAUDE_CONFIG_DIR = home;
	const socket = join(home, "inbox.sock");
	const received: string[] = [];
	const server = createServer((client) => {
		client.on("data", (chunk) => received.push(String(chunk)));
	});
	try {
		await new Promise<void>((resolve, reject) => {
			server.once("error", reject);
			server.listen(socket, resolve);
		});
		await mkdir(join(home, "sessions"));
		const record = join(home, "sessions", `${process.pid}.json`);
		const setSession = (sessionId: string, status = "idle") =>
			writeFile(
				record,
				JSON.stringify({
					pid: process.pid,
					status,
					sessionId,
					messagingSocketPath: socket,
				}),
			);
		await setSession("original");
		const agent: Agent = {
			id: "claude:original",
			name: "fixture",
			harness: "claude",
			sessionId: "original",
			pid: process.pid,
			cwd: null,
			project: null,
			branch: null,
			tags: [],
			status: "idle",
			model: null,
			activity: null,
			inbound: "accept",
			registered: false,
			reach: "push",
			createdAt: 0,
			lastSeen: 0,
			meta: { socket },
		};
		expect(
			await claude.push!.deliver(agent, "original prompt", "normal", "tester"),
		).toMatchObject({ ok: true });
		expect(received.join("")).toContain("original prompt");
		expect(received.join("")).toContain('"priority":"next"');
		await setSession("original", "busy");
		await claude.push!.deliver(agent, "queued prompt", "normal", "tester");
		expect(received.join("")).toContain('"priority":"later"');
		await setSession("original", "shell");
		const [scanned] = await claude.scan!.sessions();
		expect(scanned).toMatchObject({ sessionId: "original", status: "idle" });
		await claude.push!.deliver(agent, "after shell", "normal", "tester");
		expect(received.at(-1)).toContain("after shell");
		expect(received.at(-1)).toContain('"priority":"next"');
		await setSession("replacement");
		expect(
			await claude.push!.deliver(agent, "wrong turn", "urgent", "tester"),
		).toMatchObject({
			ok: false,
			detail: expect.stringContaining("exact conversation"),
		});
		await rm(record);
		expect(
			await claude.push!.deliver(agent, "cached fallback", "normal", "tester"),
		).toMatchObject({ ok: false });
		expect(received).toHaveLength(3);
	} finally {
		await new Promise<void>((resolve) => server.close(() => resolve()));
		restoreEnv("CLAUDE_CONFIG_DIR", previous);
		await rm(home, { recursive: true, force: true });
	}
});
