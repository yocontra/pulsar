import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { antigravityConversations } from "../src/harnesses/antigravity-ident.ts";
import { processStart } from "../src/processes.ts";
import {
	NativeHookStops,
	nativeUserTurn,
} from "../src/service/native-hook-stops.ts";
import { Store } from "../src/store.ts";
import type { Agent } from "../src/types.ts";

test("a native hook Stop is consumed once, by the selected conversation and user turn", async () => {
	const home = await mkdtemp(join(tmpdir(), "pulsar-hookstop-"));
	const prev = process.env.HOME;
	process.env.HOME = home;
	const pid = process.pid,
		birth = await processStart(pid, "user");
	if (!birth) throw new Error("Expected a live process");
	const first = "af038813-2ac9-4812-abde-cfe30fe9754a",
		second = "b99101c4-3a38-4eff-bdda-ddfd93dc3560";
	const root: Agent = {
		id: `antigravity:${first}`,
		harness: "antigravity",
		sessionId: first,
		status: "busy",
		pid,
		name: "Fixture",
		cwd: null,
		branch: null,
		project: null,
		tags: [],
		model: null,
		activity: null,
		inbound: "accept",
		registered: false,
		reach: "pull",
		lastSeen: 1,
		createdAt: 1,
		meta: { processStart: birth },
	};
	const child = {
		...root,
		id: `${root.id}/sub:${second}`,
		sessionId: second,
		pid: null,
		meta: { subagentOf: root.id },
	};
	const state = join(home, "pulsar.db");
	let store = new Store(state);
	let stops = new NativeHookStops(store);
	const restart = () => {
		store.close();
		store = new Store(state);
		stops = new NativeHookStops(store);
	};
	try {
		const dir = antigravityConversations(home);
		await mkdir(dir, { recursive: true });
		const dbs = [first, second].map(
			(id) => new DatabaseSync(join(dir, `${id}.db`)),
		);
		try {
			for (const db of dbs) {
				db.exec(
					"CREATE TABLE steps(idx integer primary key, step_type integer, metadata blob);CREATE INDEX idx_steps_step_type ON steps(step_type)",
				);
				db.prepare("INSERT INTO steps VALUES(0,14,?)").run(
					Buffer.from([10, 2, 8, 10]),
				);
			}
			expect(nativeUserTurn(first)).toEqual({ index: 0, timestamp: "080a" });
			const replacement = new Store(state);
			const standby = new NativeHookStops(replacement);
			expect((await stops.request(child, root)).result).toBe("pending");
			store.close();
			store = replacement;
			stops = standby;
			expect(stops.has(child.id)).toBe(true);
			expect(stops.shouldDenyTool(child, pid, null)).toBe(false);
			expect(stops.shouldDenyTool(root, pid, birth)).toBe(false);
			expect(stops.shouldDenyTool(child, pid, birth)).toBe(true);
			// PreToolUse deny must keep the pending stop until invocation termination consumes it.
			expect(stops.has(child.id)).toBe(true);
			expect(stops.consume(child, pid, null, "post", 1, 0)).toBe(false);
			expect(stops.consume(root, pid, birth, "post", 1, 0)).toBe(false);
			expect(stops.consume(child, pid, birth, "start", 1, 0)).toBe(false);
			expect(stops.consume(child, pid, birth, "post", 0, 0)).toBe(false);
			expect(stops.consume(child, pid, birth, "post", 1, 0)).toBe(true);
			await stops.request(child, root);
			expect(stops.consume(child, pid, birth, "pre", 1, 0)).toBe(true);
			expect(stops.has(child.id)).toBe(false);
			restart();
			expect(stops.consume(child, pid, birth, "post", 1, 0)).toBe(false);
			await stops.request(root, root);
			restart();
			dbs[0]!
				.prepare("INSERT INTO steps VALUES(4,14,?)")
				.run(Buffer.from([10, 2, 8, 11]));
			expect(stops.consume(root, pid, birth, "post", 5, 0)).toBe(false);
			expect(stops.has(root.id)).toBe(false);
			await stops.request(root, root);
			restart();
			dbs[0]!
				.prepare("UPDATE steps SET metadata=? WHERE idx=4")
				.run(Buffer.from([10, 2, 8, 12]));
			expect(stops.consume(root, pid, birth, "post", 5, 0)).toBe(false);
			await stops.request(root, root);
			expect(stops.consume(root, pid, birth, "end", undefined, undefined)).toBe(
				false,
			);
			expect(stops.has(root.id)).toBe(false);
			await stops.request(root, root);
			expect(stops.consume(root, pid, "wrong birth", "post", 5, 0)).toBe(false);
		} finally {
			for (const db of dbs) db.close();
		}
	} finally {
		store.close();
		if (prev === undefined) delete process.env.HOME;
		else process.env.HOME = prev;
		await rm(home, { recursive: true, force: true });
	}
});
