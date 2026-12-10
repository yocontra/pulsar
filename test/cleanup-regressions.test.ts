import { afterEach, describe, expect, test } from "bun:test";
import {
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RpcError } from "../src/rpc.ts";
import { HitlService } from "../src/service/hitl.ts";
import { LanesService } from "../src/service/lanes.ts";
import { Store } from "../src/store.ts";
import { BoundedMap, shQuote, writeFileAtomic } from "../src/util.ts";

describe("cleanup regression guards", () => {
	const cleanups: Array<() => void> = [];

	afterEach(() => {
		for (const fn of cleanups.splice(0).reverse()) fn();
	});

	test("shQuote safely quotes empty strings, whitespace, quotes, and command substitutions", () => {
		expect(shQuote("")).toBe("''");
		expect(shQuote("hello world")).toBe("'hello world'");
		expect(shQuote("it's $(rm -rf /) `id`")).toBe(
			"'it'\\''s $(rm -rf /) `id`'",
		);
	});

	test("BoundedMap enforces max capacity and evicts oldest entry cleanly", () => {
		const map = new BoundedMap<string, number>(2);
		map.set("a", 1);
		map.set("b", 2);
		expect([...map.entries()]).toEqual([
			["a", 1],
			["b", 2],
		]);
		// Refreshing an existing key does not grow past capacity
		map.set("a", 10);
		expect(map.size).toBe(2);
		expect(map.get("a")).toBe(10);
		// Adding a third key evicts the oldest entry
		map.set("c", 3);
		expect(map.size).toBe(2);
		expect(map.has("b")).toBe(false);
		expect(map.get("c")).toBe(3);
	});

	test("writeFileAtomic writes atomically with exact file mode and leaves no temp files", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pulsar-atomic-test-"));
		cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
		const target = join(dir, "secret.json");

		await writeFileAtomic(target, '{"secret":"ok"}\n', { mode: 0o600 });
		expect(readFileSync(target, "utf8")).toBe('{"secret":"ok"}\n');
		expect(statSync(target).mode & 0o777).toBe(0o600);
		expect(readdirSync(dir)).toEqual(["secret.json"]);
	});

	test("LanesService.cancel throws conflict when task is already done or cancelled", () => {
		let now = 1_700_000_000_000;
		const store = new Store(":memory:");
		cleanups.push(() => store.close());
		const lanes = new LanesService({ store, now: () => now });
		lanes.create({
			slug: "conflict-lane",
			title: "Conflict Lane",
			tasks: [
				{ id: "t-done", title: "Finish first" },
				{ id: "t-cancel", title: "Cancel first" },
			],
		});
		const claimed = lanes.claim(
			"conflict-lane",
			{ id: "agent:a1", name: "worker" },
			{ leaseSec: 60 },
		);
		expect(claimed).not.toBeNull();
		lanes.complete("t-done", "ok");
		expect(() => lanes.cancel("t-done")).toThrow(RpcError);
		try {
			lanes.cancel("t-done");
		} catch (e) {
			expect((e as RpcError).code).toBe("conflict");
		}

		now += 1000;
		const cancelled = lanes.cancel("t-cancel");
		expect(cancelled.status).toBe("cancelled");
		// Repeating cancel on an already-cancelled non-done task stays idempotent
		expect(lanes.cancel("t-cancel").status).toBe("cancelled");
	});

	test("HitlService.resolve throws conflict when request is already resolved", () => {
		const store = new Store(":memory:");
		cleanups.push(() => store.close());
		const hitl = new HitlService({ store });
		const created = hitl.createRequest({
			agentId: "agent:w1",
			agentName: "worker",
			messageId: "m_hitl_conflict",
			body: "Pick an option",
			payload: {
				kind: "choices",
				title: "Pick one",
				options: [{ id: "a", label: "Option A" }],
			},
		});
		hitl.resolve(created.id, "answered", { choiceIds: ["a"] });
		try {
			hitl.resolve(created.id, "dismissed", null);
			throw new Error("expected conflict");
		} catch (e) {
			expect(e).toBeInstanceOf(RpcError);
			expect((e as RpcError).code).toBe("conflict");
		}
	});
});
