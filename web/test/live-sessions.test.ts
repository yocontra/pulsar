import "./window-shim.ts";
import { afterEach, expect, test } from "bun:test";
import { focusManager, QueryClient } from "@tanstack/react-query";
import { api } from "../src/api/client.ts";
import type { ServerEvent, TranscriptEvent } from "../src/api/types.ts";
import { keys } from "../src/data/keys.ts";
import { LiveSync, type Transport } from "../src/data/live.ts";
import { observeLive } from "../src/data/observe.ts";
import type { TranscriptData } from "../src/data/patch.ts";
import { createPrefetcher } from "../src/data/prefetch.ts";
import { transcriptDef } from "../src/data/queries.ts";
import { makeTranscriptEvent as ev } from "./helpers.tsx";

const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));
const POLL = 30;
const realTranscript = api.transcript;
let stop = () => {};
afterEach(() => {
	stop();
	api.transcript = realTranscript;
	focusManager.setFocused(undefined);
});

/**
 * One stream with one session slot, as in src/transport/events.ts: a subscription or
 * a page read with a stream ID moves the slot, live events reach only the
 * session in the slot, and a new subscription gets no transcript snapshot.
 */
async function daemon() {
	focusManager.setFocused(true);
	const log = new Map<string, TranscriptEvent[]>();
	const reads: string[] = [];
	const posts: (string | null)[] = [];
	let slot: string | null = null;
	let emit: (e: ServerEvent) => void = () => {};
	const events = (id: string) => log.get(id) ?? [];
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false, staleTime: 1000 } },
	});
	client.mount();
	const live = new LiveSync({
		client,
		debounceMs: 10,
		frame: (fn) => fn(),
		transport: ((h) => {
			emit = h.onEvent;
			h.onState("open");
			return { close: () => {} };
		}) as Transport,
		subscribe: async (_, sub) => {
			await tick(2);
			posts.push(sub.session);
			slot = sub.session;
			return true;
		},
	});
	api.transcript = (async (id: string, _cursor: unknown, stream?: string) => {
		reads.push(id);
		await tick(2);
		if (stream) slot = id;
		const page = {
			events: [...events(id)],
			cursor: null,
			available: true,
		};
		await tick(2);
		return page;
	}) as typeof api.transcript;
	const watch = (id: string, fn: (events: TranscriptEvent[]) => void) =>
		live.on("transcript", (v) => {
			if (v.agentId === id) fn(v.events);
		});
	const followed = (stream: string, id: string) => {
		void live.followedTranscript(stream, id);
	};
	const flush = () => live.flush();
	const prefetch = createPrefetcher(
		client,
		flush,
		watch,
		(id) => live.streamFor(id, true),
		followed,
	);
	const mounts: (() => void)[] = [];
	stop = () => {
		for (const off of mounts) off();
		live.dispose();
		client.unmount();
		client.clear();
	};
	live.start();
	emit({
		type: "ready",
		data: { streamId: "s1", bootId: "b", resumed: false },
	});
	await tick(5);
	const observe = (def: Parameters<typeof observeLive>[2]) => {
		const seen = observeLive(client, live, def);
		mounts.push(seen.stop);
		return seen.stop;
	};
	return {
		live,
		reads,
		posts,
		/** A tap, as in src/data/bridge.ts: the agent row mounts first. */
		tap(id: string) {
			observe({
				queryKey: keys.agent(id),
				queryFn: async () => ({ id }),
				poll: false,
			});
			prefetch(id, undefined, true);
		},
		mount(id: string, poll = POLL) {
			const def = transcriptDef(
				client,
				id,
				flush,
				watch,
				(agent) => live.streamFor(agent),
				followed,
			);
			return observe({ ...def, poll });
		},
		say(id: string, text: string) {
			const e = ev(text, events(id).length + 1);
			log.set(id, [...events(id), e]);
			if (slot === id)
				emit({ type: "transcript", data: { agent: id, events: [e] } });
		},
		shown: (id: string) =>
			client
				.getQueryData<TranscriptData>(keys.transcript(id))
				?.events.map((e) => e.id) ?? [],
	};
}

for (const other of [false, true])
	test(`no event is lost on tap-to-open${other ? " beside an open session" : ""}`, async () => {
		for (const [beforeMount, afterMount] of [
			[0, 0],
			[3, 0],
			[20, 0],
			[0, 8],
			[20, 8],
		] as const) {
			const d = await daemon();
			if (other) {
				d.mount("a");
				await tick(40);
			}
			d.say("b", "history");
			d.tap("b");
			const said = ["history"];
			const say = (text: string) => {
				d.say("b", text);
				said.push(text);
			};
			await tick(beforeMount);
			say("before-mount");
			d.mount("b");
			await tick(afterMount);
			say("after-mount");
			for (let i = 0; i < 8; i++) {
				await tick(3);
				say(`live-${i}`);
			}
			await tick(POLL);
			expect(d.shown("b")).toEqual(said);
			stop();
		}
	});

test("two open sessions do not take the stream from each other", async () => {
	const d = await daemon();
	d.mount("a");
	await tick(30);
	d.mount("b");
	await tick(60);
	const posts = d.posts.length;
	const reads = d.reads.length;
	await tick(POLL * 8);
	const later = d.reads.slice(reads);
	expect(later.filter((id) => id === "b")).toEqual([]);
	expect(later.filter((id) => id === "a").length).toBeGreaterThan(2);
	expect(d.posts.length).toBe(posts);

	d.say("b", "live");
	expect(d.shown("b")).toEqual(["live"]);
});

test("a mounted session reloads once when it becomes covered", async () => {
	const d = await daemon();
	// No poll runs here, so only the reload can find the event in the gap.
	const NO_POLL = 60_000;
	d.mount("a", NO_POLL);
	await tick(30);
	const closeB = d.mount("b", NO_POLL);
	await tick(60);
	expect(d.reads).toEqual(["a", "b"]);
	closeB();
	d.say("a", "in the gap");
	await tick(100);
	expect(d.shown("a")).toEqual(["in the gap"]);
	expect(d.reads).toEqual(["a", "b", "a"]);
	d.say("a", "live");
	expect(d.shown("a")).toEqual(["in the gap", "live"]);
});

test("a normal open reads the transcript once", async () => {
	const d = await daemon();
	d.tap("a");
	d.mount("a");
	await tick(POLL * 4);
	expect(d.reads).toEqual(["a"]);
});
