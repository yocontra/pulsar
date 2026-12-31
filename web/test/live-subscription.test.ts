import "./window-shim.ts";
import { afterEach, expect, test } from "bun:test";
import { QueryClient, QueryObserver } from "@tanstack/react-query";
import type { ServerEvent } from "../src/api/types.ts";
import { keys } from "../src/data/keys.ts";
import { LiveSync } from "../src/data/live.ts";

let stop = () => {};
afterEach(() => stop());

/** A daemon with one session per stream, and timers that the test runs. */
async function rig() {
	const client = new QueryClient();
	let emit: (e: ServerEvent) => void = () => {};
	const timers = new Map<number, { fn: () => void; ms: number }>();
	let timer = 0;
	const daemon = {
		session: null as string | null,
		answer: "ok" as "ok" | "lost" | "refused",
		posts: 0,
	};
	const live = new LiveSync({
		client,
		transport: (h) => {
			emit = h.onEvent;
			h.onState("open");
			return { close: () => {} };
		},
		setTimeout: (fn, ms) => {
			timers.set(++timer, { fn, ms });
			return timer;
		},
		clearTimeout: (t) => void timers.delete(t as number),
		subscribe: async (_, sub) => {
			daemon.posts++;
			if (daemon.answer === "refused") return false;
			daemon.session = sub.session;
			if (daemon.answer === "lost") throw new TypeError("network error");
			return true;
		},
	});
	stop = () => {
		live.dispose();
		client.clear();
	};
	const settle = async () => {
		for (let i = 0; i < 10; i++) await Promise.resolve();
	};
	live.start();
	emit({ type: "ready", data: { streamId: "s", bootId: "b", resumed: false } });
	await settle();
	return {
		live,
		daemon,
		waits: () => [...timers.values()].map((t) => t.ms),
		/** Runs the timers that wait now. */
		async run() {
			const due = [...timers.values()];
			timers.clear();
			for (const t of due) t.fn();
			await settle();
		},
		open(id: string) {
			return new QueryObserver(client, {
				queryKey: keys.agent(id),
				queryFn: () => new Promise(() => {}),
			}).subscribe(() => {});
		},
	};
}

test("going back to a session subscribes again when the last answer was lost", async () => {
	const r = await rig();
	r.open("a");
	await r.run();
	expect(r.daemon.session).toBe("a");

	r.daemon.answer = "lost";
	const closeB = r.open("b");
	await r.run();
	expect(r.daemon.session).toBe("b");

	r.daemon.answer = "ok";
	closeB();
	await r.run();
	expect(r.daemon.session).toBe("a");
});

for (const answer of ["lost", "refused"] as const)
	test(`a ${answer} subscription is tried again, more slowly each time`, async () => {
		const r = await rig();
		r.daemon.answer = answer;
		r.open("a");
		await r.run();
		const waits: number[] = [];
		for (let i = 0; i < 6; i++) {
			waits.push(...r.waits());
			await r.run();
		}
		expect(waits).toEqual([1000, 2000, 4000, 8000, 15_000, 15_000]);

		r.daemon.answer = "ok";
		await r.run();
		expect(r.daemon.session).toBe("a");
		expect(r.live.isCovered('["agent","a"]')).toBe(true);
		expect(r.waits()).toEqual([]);

		r.daemon.answer = answer;
		r.open("b");
		await r.run();
		expect(r.waits()).toEqual([1000]);
	});
