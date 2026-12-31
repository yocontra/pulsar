import "./window-shim.ts";
import { afterAll, beforeEach, expect, spyOn, test } from "bun:test";
import type { Hello } from "../src/api/types.ts";

const g = globalThis as Record<string, unknown>;
const saved = { fetch: g.fetch, localStorage: g.localStorage };
const items = new Map<string, string>();
g.localStorage = {
	get length() {
		return items.size;
	},
	key: (i: number) => [...items.keys()][i] ?? null,
	getItem: (k: string) => items.get(k) ?? null,
	setItem: (k: string, v: string) => void items.set(k, v),
	removeItem: (k: string) => void items.delete(k),
};

const { api, ApiError } = await import("../src/api/client.ts");
const { skippedForSends } = await import("../src/api/prove-state.ts");
const { hello } = await import("../src/lib/store.ts");
const { drain, ownerOf, pending } = await import("../src/data/outbox.ts");

const host = {
	machineId: "m1",
	you: { login: "me", name: "Me" },
} as unknown as Hello;
hello.value = host;
skippedForSends.value = true;
const online = Object.getOwnPropertyDescriptor(navigator, "onLine");
Object.defineProperty(navigator, "onLine", { value: true, configurable: true });

const waits: number[] = [];
const realTimeout = globalThis.setTimeout;
globalThis.setTimeout = ((fn: () => void, ms: number, ...rest: []) => {
	// The outbox's own retry timer: noted, never run.
	if (ms >= 2000 && ms <= 60_000 && !String(fn).includes("abort")) {
		waits.push(ms);
		return 0;
	}
	return realTimeout(fn, ms, ...rest);
}) as typeof setTimeout;

function queue(clientId: string, target: string, error?: string) {
	items.set(
		`pulsar.outbox.v1.${clientId}`,
		JSON.stringify({
			owner: ownerOf(host),
			target,
			label: target,
			req: { ids: [target], body: clientId, clientId },
			at: Date.now(),
			verified: false,
			...(error ? { error } : {}),
		}),
	);
}

beforeEach(() => {
	items.clear();
	waits.length = 0;
});
afterAll(() => {
	globalThis.setTimeout = realTimeout;
	g.fetch = saved.fetch;
	g.localStorage = saved.localStorage;
	hello.value = null;
	skippedForSends.value = false;
	if (online) Object.defineProperty(navigator, "onLine", online);
	else delete (navigator as { onLine?: boolean }).onLine;
});

test("retries slow down while the daemon answers but the send fails", async () => {
	const check = spyOn(api, "hello").mockResolvedValue(host);
	g.fetch = async () =>
		new Response(JSON.stringify({ error: { code: "x", message: "busy" } }), {
			status: 408,
		});
	queue("one", "claude:1");
	for (let i = 0; i < 6; i++) await drain();
	expect(waits).toEqual([4000, 8000, 16_000, 32_000, 60_000, 60_000]);

	g.fetch = async () =>
		new Response(
			JSON.stringify({
				message: { id: "m_1" },
				count: 1,
				totals: {},
				receipts: [],
			}),
		);
	await drain();
	expect(items.size).toBe(0);
	waits.length = 0;
	g.fetch = async () => {
		throw new TypeError("offline");
	};
	queue("two", "claude:1");
	await drain();
	expect(waits).toEqual([4000]);
	check.mockRestore();
});

test("Retry during an automatic attempt runs after it", async () => {
	let answer = (_: Hello) => {};
	const check = spyOn(api, "hello").mockImplementation(
		() =>
			new Promise((ok) => {
				answer = ok;
			}),
	);
	const sent: string[] = [];
	const send = spyOn(api, "send").mockImplementation(async (req) => {
		sent.push(req.clientId!);
		throw new ApiError("http", 404, {
			error: { code: "not_found", message: "No such agent" },
		});
	});
	g.fetch = async () => {
		throw new TypeError("offline");
	};
	queue("waiting", "claude:1");
	queue("review", "claude:2", "Confirm your identity to retry.");
	queue("other", "claude:3", "Confirm your identity to retry.");
	const settle = () => new Promise((ok) => realTimeout(ok, 5));
	const auto = drain();
	await settle();
	for (const id of ["review", "other"])
		void drain(JSON.parse(items.get(`pulsar.outbox.v1.${id}`)!));
	answer(host);
	await auto;
	for (let i = 0; i < 2; i++) {
		await settle();
		answer(host);
	}
	await settle();
	expect(sent).toEqual(["review", "other"]);
	expect(pending.value.find((e) => e.req.clientId === "review")?.error).toBe(
		"No such agent",
	);
	check.mockRestore();
	send.mockRestore();
});
