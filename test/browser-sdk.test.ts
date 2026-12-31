import { afterEach, expect, test } from "bun:test";
import type { z } from "zod";
import {
	PulsarBrowserClient,
	type PulsarSubscription,
} from "../src/browser-sdk.ts";
import { SubscriptionBody } from "../src/transport/http-schemas.ts";
import { until } from "./helpers.ts";

const cleanups: (() => void)[] = [];
afterEach(() => {
	for (const fn of cleanups.splice(0).reverse()) fn();
});

/** Answers each stream request with the next list of frames, then ends it. */
function streams(...answers: (string | number)[]) {
	const opened: Headers[] = [];
	const puts: unknown[] = [];
	const fetchFn = (async (_url: string, init?: RequestInit) => {
		if (init?.method === "PUT") {
			puts.push(JSON.parse(String(init.body)));
			return Response.json({ ok: true });
		}
		opened.push(new Headers(init?.headers));
		const next = answers.shift();
		if (typeof next === "number") return new Response("", { status: next });
		if (next !== undefined) return new Response(next);
		return new Response(
			new ReadableStream({
				start: (c) =>
					init?.signal?.addEventListener("abort", () => c.error("stopped")),
			}),
		);
	}) as typeof fetch;
	const client = new PulsarBrowserClient({ fetch: fetchFn });
	cleanups.push(() => client.close());
	return { client, opened, puts };
}

test("subscribe reconnects when the server ends the stream", async () => {
	const { client, opened, puts } = streams(
		'id: a.1\nevent: ready\ndata: {"streamId":"a"}\n\n',
		'event: ready\ndata: {"streamId":"b"}\n\n',
	);
	const errors: unknown[] = [];
	const events: string[] = [];
	cleanups.push(
		client.subscribe({ session: "s" }, (e) => events.push(e), {
			onError: (e) => errors.push(e),
		}),
	);
	await until(() => opened.length === 3, 5000);
	expect(events).toEqual(["ready", "ready"]);
	expect(opened.map((h) => h.get("last-event-id"))).toEqual([
		null,
		"a.1",
		"a.1",
	]);
	expect(puts).toHaveLength(2);
	expect(errors).toHaveLength(2);
	expect(errors[0]).toMatchObject({ code: "stream_closed" });
});

test("subscribePlugin gives named events in a browser, and stops on a refusal", async () => {
	const saved = globalThis.EventSource;
	globalThis.EventSource = class {
		addEventListener() {}
		close() {}
	} as unknown as typeof EventSource;
	cleanups.push(() => {
		globalThis.EventSource = saved;
	});
	const { client, opened } = streams(
		'event: widget:state\ndata: {"on":true}\n\n',
		404,
	);
	const events: unknown[] = [];
	const errors: unknown[] = [];
	cleanups.push(
		client.subscribePlugin("office-3d", (e, data) => events.push([e, data]), {
			onError: (e) => errors.push(e),
		}),
	);
	await until(() => errors.length === 2, 5000);
	expect(events).toEqual([["widget:state", { on: true }]]);
	expect(errors[1]).toMatchObject({ status: 404 });
	// Wait past RETRY_MIN_MS (500 ms) to confirm a 404 stops retries.
	await Bun.sleep(600);
	expect(opened).toHaveLength(2);
});

test("every field of a typed subscription is one that the server accepts", () => {
	const full: Required<PulsarSubscription> = {
		expanded: ["a"],
		window: { group: "projects", filter: "x", sort: "recent" },
		session: "s",
		subagents: ["s"],
		query: "q",
		results: { selector: "*", sort: "name", offset: 0, limit: 50 },
		receipts: ["m"],
		queue: ["s"],
		git: ["s"],
		changes: { agent: "claude:x", mode: "worktree" },
	};
	const typed: z.input<typeof SubscriptionBody> = full;
	const back: PulsarSubscription = typed;
	expect(SubscriptionBody.parse(back)).toEqual(full as never);
});
