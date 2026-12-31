import "./window-shim.ts";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { QueryClient } from "@tanstack/react-query";
import { LiveSync } from "../src/data/live.ts";

const g = globalThis as Record<string, unknown>;
const saved = { fetch: g.fetch, localStorage: g.localStorage };

beforeAll(() => {
	g.localStorage ??= {
		getItem: () => null,
		setItem: () => {},
		removeItem: () => {},
	};
});
afterAll(() => {
	g.fetch = saved.fetch;
	g.localStorage = saved.localStorage;
});

describe("live reconnect", () => {
	test("openEvents().nudge() reconnects immediately without waiting for backoff or stall timeout", async () => {
		const { openEvents } = await import("../src/api/client.ts");
		let attempts = 0;
		const aborts: number[] = [];
		g.fetch = (_url: string, init?: RequestInit) => {
			const n = ++attempts;
			if (n === 1) {
				return new Promise((_resolve, reject) => {
					init?.signal?.addEventListener("abort", () => {
						aborts.push(n);
						const err = new Error("aborted");
						err.name = "AbortError";
						reject(err);
					});
				});
			}
			const body = new ReadableStream<Uint8Array>({
				start(controller) {
					controller.enqueue(
						new TextEncoder().encode(
							'id: b.s.1\nevent: ready\ndata: {"streamId":"s","bootId":"b","resumed":false}\n\n',
						),
					);
				},
			});
			return Promise.resolve(
				new Response(body, {
					status: 200,
					headers: { "Content-Type": "text/event-stream" },
				}),
			);
		};

		let opened = false;
		const conn = openEvents(
			{
				onEvent: (e) => {
					if (e.type === "ready") opened = true;
				},
				onState: () => {},
			},
			60_000,
		);
		try {
			expect(attempts).toBe(1);
			expect(typeof conn.lastHeardAt()).toBe("number");
			conn.nudge();
			const deadline = Date.now() + 1000;
			while (!opened && Date.now() < deadline)
				await new Promise((r) => setTimeout(r, 10));
			expect(aborts).toEqual([1]);
			expect(attempts).toBe(2);
			expect(opened).toBe(true);
		} finally {
			conn.close();
		}
	});

	test("readSseStream exits promptly on abort even when reader never resolves", async () => {
		const { readSseStream } = await import("../src/api/sse.ts");
		let cancelled = false;
		const body = new ReadableStream<Uint8Array>({
			pull() {
				return new Promise(() => {});
			},
			cancel() {
				cancelled = true;
			},
		});
		const ctrl = new AbortController();
		const run = readSseStream(body, {
			signal: ctrl.signal,
			onFrame: () => {},
		});
		setTimeout(() => ctrl.abort(), 15);
		const finished = await Promise.race([
			run.then(() => true),
			new Promise<boolean>((r) => setTimeout(() => r(false), 500)),
		]);
		expect(finished).toBe(true);
		expect(cancelled).toBe(true);
	});

	test("openEvents recovers from a hung stream body on nudge and stall watchdog", async () => {
		const { openEvents } = await import("../src/api/client.ts");
		let attempts = 0;
		g.fetch = () => {
			const n = ++attempts;
			if (n === 1) {
				const hung = new ReadableStream<Uint8Array>({
					pull() {
						return new Promise(() => {});
					},
				});
				return Promise.resolve(
					new Response(hung, {
						status: 200,
						headers: { "Content-Type": "text/event-stream" },
					}),
				);
			}
			const body = new ReadableStream<Uint8Array>({
				start(controller) {
					controller.enqueue(
						new TextEncoder().encode(
							'id: b.s.2\nevent: ready\ndata: {"streamId":"s2","bootId":"b","resumed":false}\n\n',
						),
					);
				},
			});
			return Promise.resolve(
				new Response(body, {
					status: 200,
					headers: { "Content-Type": "text/event-stream" },
				}),
			);
		};

		const readyIds: string[] = [];
		const conn = openEvents(
			{
				onEvent: (e) => {
					if (e.type === "ready") readyIds.push(e.data.streamId);
				},
				onState: () => {},
			},
			60_000,
		);
		try {
			await new Promise((r) => setTimeout(r, 20));
			conn.nudge();
			const deadline = Date.now() + 1000;
			while (readyIds.length === 0 && Date.now() < deadline)
				await new Promise((r) => setTimeout(r, 10));
			expect(attempts).toBe(2);
			expect(readyIds).toEqual(["s2"]);
		} finally {
			conn.close();
		}

		// Also verify stall watchdog fires when a stream body hangs after headers.
		attempts = 0;
		readyIds.length = 0;
		const conn2 = openEvents(
			{
				onEvent: (e) => {
					if (e.type === "ready") readyIds.push(e.data.streamId);
				},
				onState: () => {},
			},
			40,
		);
		try {
			const deadline = Date.now() + 2500;
			while (readyIds.length === 0 && Date.now() < deadline)
				await new Promise((r) => setTimeout(r, 20));
			expect(attempts).toBeGreaterThanOrEqual(2);
			expect(readyIds).toEqual(["s2"]);
		} finally {
			conn2.close();
		}
	});

	test("one stall of the event stream schedules one retry", async () => {
		const { openEvents } = await import("../src/api/client.ts");
		g.fetch = () =>
			Promise.resolve(
				new Response(
					new ReadableStream({ pull: () => new Promise(() => {}) }),
					{
						status: 200,
					},
				),
			);
		const states: string[] = [];
		const conn = openEvents(
			{ onEvent: () => {}, onState: (s) => states.push(s) },
			30,
		);
		try {
			const deadline = Date.now() + 1000;
			while (states.length < 2 && Date.now() < deadline)
				await new Promise((r) => setTimeout(r, 10));
			expect(states).toEqual(["open", "retrying"]);
		} finally {
			conn.close();
		}
	});

	test("a hidden page does not open the event stream when the network returns", async () => {
		const { live, onlineManager, startLive } = await import(
			"../src/data/runtime.ts"
		);
		g.fetch = () => new Promise(() => {});
		const doc = g.document;
		const page = { hidden: true, addEventListener: () => {} };
		g.document = page;
		try {
			startLive();
			// What the page does 10 s after it is hidden.
			live.stop();
			onlineManager.setOnline(false);
			onlineManager.setOnline(true);
			expect(live.state).toBe("closed");
			page.hidden = false;
			onlineManager.setOnline(false);
			onlineManager.setOnline(true);
			expect(live.state).toBe("connecting");
		} finally {
			live.stop();
			g.document = doc;
		}
	});

	test("LiveSync.reconnectNow() nudges existing transport and isStale() checks lastHeardAt", () => {
		let now = 10_000;
		let nudged = 0;
		let lastHeard = 10_000;
		const client = new QueryClient();
		const sync = new LiveSync({
			client,
			now: () => now,
			subscribe: async () => true,
			transport: () => ({
				close: () => {},
				nudge: () => {
					nudged++;
				},
				lastHeardAt: () => lastHeard,
			}),
		});
		sync.start();
		expect(sync.isStale(5_000)).toBe(false);
		now = 16_000;
		expect(sync.isStale(5_000)).toBe(true);
		sync.reconnectNow();
		expect(nudged).toBe(1);
		expect(sync.state).toBe("connecting");
		lastHeard = 16_000;
		expect(sync.isStale(5_000)).toBe(false);
		sync.dispose();
	});
});
