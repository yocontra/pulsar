import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	type OpenFiles,
	openSessionFile,
} from "../src/harnesses/pi-sessions.ts";

let home: string;
let base = 900_000_000;
beforeEach(() => {
	home = mkdtempSync(join(tmpdir(), "pulsar-pi-open-"));
	base += 1000;
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

function fixture(count: number) {
	const folder = join(home, ".omp", "agent", "sessions", "-proj");
	mkdirSync(folder, { recursive: true });
	const pids = Array.from({ length: count }, (_, i) => base + i);
	const file = (pid: number) => join(folder, `t_${pid}.jsonl`);
	for (const pid of pids) writeFileSync(file(pid), "{}\n");
	const calls: number[][] = [];
	let cut = false;
	const open: OpenFiles = async (pid) => {
		calls.push([pid]);
		return [file(pid)];
	};
	open.many = async (batch) => {
		calls.push(batch);
		return cut ? null : new Map(batch.map((p) => [p, [file(p)]]));
	};
	const pass = async () => {
		const found: (string | null)[] = [];
		for (const pid of pids)
			found.push(await openSessionFile(".omp", pid, home, open));
		return found;
	};
	return {
		pids,
		calls,
		pass,
		expected: pids.map(file),
		cutBatches: () => {
			cut = true;
		},
	};
}

// The cache reads Date.now(), so a later pass can start without a real wait.
async function later<T>(ms: number, fn: () => Promise<T>) {
	const now = Date.now;
	Date.now = () => now() + ms;
	try {
		return await fn();
	} finally {
		Date.now = now;
	}
}

test("a later pass over all agents reads their open files once", async () => {
	const f = fixture(20);
	expect(await f.pass()).toEqual(f.expected);
	f.calls.length = 0;
	expect(await later(6000, f.pass)).toEqual(f.expected);
	expect(f.calls).toHaveLength(1);
	expect(new Set(f.calls[0])).toEqual(new Set(f.pids));
});

test("an incomplete batch falls back to one read for each agent", async () => {
	const f = fixture(5);
	await f.pass();
	f.cutBatches();
	expect(await later(6000, f.pass)).toEqual(f.expected);
});

test("agents that nobody asks for any more leave the batch", async () => {
	const f = fixture(3);
	await f.pass();
	f.calls.length = 0;
	await later(3 * 60_000, f.pass);
	expect(f.calls.every((c) => c.length === 1)).toBe(true);
});
