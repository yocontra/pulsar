import "./window-shim.ts";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { QueryClient } from "@tanstack/react-query";

const store = new Map<string, string>();
const calls: string[] = [];
const g = globalThis as Record<string, unknown>;
const saved = {
	fetch: g.fetch,
	localStorage: g.localStorage,
	location: g.location,
};
const loc = { hash: "" };

beforeAll(() => {
	g.location = loc;
	g.localStorage = {
		getItem: (k: string) => store.get(k) ?? null,
		setItem: (k: string, v: string) => store.set(k, v),
		removeItem: (k: string) => store.delete(k),
	};
	g.fetch = async (url: string) => {
		const u = String(url);
		calls.push(u);
		const empty = {
			items: [],
			total: 0,
			nextCursor: null,
			events: [],
			cursor: null,
		};
		const body = u.startsWith("/api/v1/bootstrap")
			? { hello: { ok: true }, tree: empty, attention: empty, recent: empty }
			: empty;
		return new Response(JSON.stringify(body), {
			status: 200,
			headers: { "content-type": "application/json" },
		});
	};
});
afterAll(() => {
	Object.assign(g, saved);
	delete g.__pulsarPreload;
});

function runPreload() {
	calls.length = 0;
	new Function(
		readFileSync(join(import.meta.dir, "..", "public", "preload.js"), "utf8"),
	)();
	return [...calls];
}

describe("data preload", () => {
	test("consumes preloaded bootstrap/children once, expands default tree, preloads deep links, validates tokens", async () => {
		store.set("pulsar.sort", JSON.stringify("busy"));
		store.set(
			"pulsar.expanded.machines",
			JSON.stringify(["m:abc", "m:abc/p:my app"]),
		);
		expect(runPreload()).toEqual([
			"/api/v1/bootstrap?group=machines&sort=busy&limit=100",
			"/api/v1/tree/m%3Aabc/children?sort=busy",
			"/api/v1/tree/m%3Aabc%2Fp%3Amy%20app/children?sort=busy",
		]);
		const { defs, expandNextTree, transcriptDef } = await import(
			"../src/data/queries.ts"
		);
		const { keys } = await import("../src/data/keys.ts");
		const { takePreload } = await import("../src/api/client.ts");
		const client = new QueryClient();
		const signal = new AbortController().signal;
		calls.length = 0;
		await defs.hello().queryFn({ signal });
		await defs.tree(client, "machines", "", "busy").queryFn({ signal });
		await defs.attention().queryFn({ signal });
		await defs.recent().queryFn({ signal });
		await defs.children(client, "m:abc", "", "busy").queryFn({ signal });
		await defs
			.children(client, "m:abc/p:my app", "", "busy")
			.queryFn({ signal });
		expect(calls).toEqual([]);
		await defs.attention().queryFn({ signal });
		expect(calls).toEqual(["/api/v1/attention"]);

		store.delete("pulsar.sort");
		store.delete("pulsar.expanded.machines");
		expect(runPreload()).toEqual([
			"/api/v1/bootstrap?group=machines&sort=needs&limit=100&expand=default",
		]);
		calls.length = 0;
		expandNextTree("default");
		g.__pulsarPreload = new Map([
			[
				"/tree?group=machines&sort=needs&limit=100&expand=default",
				{
					at: Date.now(),
					token: null,
					res: Promise.resolve(
						Response.json({
							items: [{ id: "m:1" }],
							total: 1,
							nextCursor: null,
							expanded: {
								"m:1": {
									items: [{ id: "m:1/p:a" }],
									total: 1,
									nextCursor: null,
								},
							},
						}),
					),
				},
			],
		]);
		expect(
			await defs.tree(client, "machines", "", "needs").queryFn({ signal }),
		).toEqual({ items: [{ id: "m:1" }], total: 1, nextCursor: null } as never);
		expect(client.getQueryData(keys.children("m:1", "", "needs"))).toEqual({
			items: [{ id: "m:1/p:a" }],
			total: 1,
			nextCursor: null,
		});
		await defs.tree(client, "machines", "", "needs").queryFn({ signal });
		expect(calls).toEqual(["/api/v1/tree?group=machines&sort=needs&limit=100"]);

		store.set("pulsar.expanded.machines", "[]");
		loc.hash = "#/a/claude%3Aabc%2F1";
		const deep = runPreload();
		loc.hash = "";
		expect(deep.slice(-2)).toEqual([
			"/api/v1/agents/claude%3Aabc%2F1",
			"/api/v1/agents/claude%3Aabc%2F1/transcript",
		]);
		calls.length = 0;
		await defs.agent("claude:abc/1").queryFn({ signal });
		await transcriptDef(
			client,
			"claude:abc/1",
			async () => {},
			undefined,
			() => null,
		).queryFn({ signal });
		expect(calls).toEqual([]);
		loc.hash = "#/a/claude%3Aabc%2F1";
		runPreload();
		loc.hash = "";
		calls.length = 0;
		let flushed = false;
		await transcriptDef(
			client,
			"claude:abc/1",
			async () => {},
			undefined,
			() => "s0",
		).queryFn({ signal });
		expect(calls).toEqual([]);
		await transcriptDef(
			client,
			"claude:abc/1",
			async () => {
				flushed = true;
			},
			undefined,
			() => "s1",
		).queryFn({ signal });
		expect(flushed).toBe(true);
		expect(calls).toEqual([
			"/api/v1/agents/claude%3Aabc%2F1/transcript?stream=s1",
		]);

		store.set("pulsar.sort", JSON.stringify("<script>"));
		store.set("pulsar.session", "tok-1");
		expect(runPreload()).toContain(
			"/api/v1/bootstrap?group=machines&sort=needs&limit=100",
		);
		store.delete("pulsar.session");
		expect(takePreload("/hello", null)).toBeNull();
		expect(takePreload("/hello", "tok-1")).toBeNull();
		expect(takePreload("/attention", "tok-1")).not.toBeNull();
		expect(takePreload("/recent", "tok-1", Date.now() + 11_000)).toBeNull();
	});
});
