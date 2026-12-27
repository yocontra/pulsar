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
