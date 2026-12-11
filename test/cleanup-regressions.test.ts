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

	test("shQuote, BoundedMap eviction & writeFileAtomic permissions", async () => {
		expect(shQuote("")).toBe("''");
		expect(shQuote("hello world")).toBe("'hello world'");
		expect(shQuote("it's $(rm -rf /) `id`")).toBe(
			"'it'\\''s $(rm -rf /) `id`'",
		);

		const map = new BoundedMap<string, number>(2);
		map.set("a", 1);
		map.set("b", 2);
		expect([...map.entries()]).toEqual([
			["a", 1],
			["b", 2],
		]);
		map.set("a", 10);
		expect([map.size, map.get("a")]).toEqual([2, 10]);
		map.set("c", 3);
		expect([map.size, map.has("b"), map.get("c")]).toEqual([2, false, 3]);

		const dir = mkdtempSync(join(tmpdir(), "pulsar-atomic-test-"));
		cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
		const target = join(dir, "secret.json");
		await writeFileAtomic(target, '{"secret":"ok"}\n', { mode: 0o600 });
		expect(readFileSync(target, "utf8")).toBe('{"secret":"ok"}\n');
		expect(statSync(target).mode & 0o777).toBe(0o600);
		expect(readdirSync(dir)).toEqual(["secret.json"]);
	});

	test("LanesService.cancel & HitlService.resolve throw conflict once already settled", () => {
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
		expect(
			lanes.claim(
				"conflict-lane",
				{ id: "agent:a1", name: "worker" },
				{ leaseSec: 60 },
			),
		).not.toBeNull();
		lanes.complete("t-done", "ok");
		expect(() => lanes.cancel("t-done")).toThrow(RpcError);
		try {
			lanes.cancel("t-done");
		} catch (e) {
			expect((e as RpcError).code).toBe("conflict");
		}
		now += 1000;
		expect(lanes.cancel("t-cancel").status).toBe("cancelled");
		expect(lanes.cancel("t-cancel").status).toBe("cancelled");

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
