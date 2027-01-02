import { expect, test } from "bun:test";
import {
	firstLink,
	linkNext,
	type StreamLink,
	type StreamLinkEvent,
} from "../src/api/stream-state.ts";

const connecting: StreamLink = { kind: "connecting", gen: 3, retryMs: 4000 };
const open: StreamLink = { kind: "open", gen: 3, retryMs: 1000 };
const waiting: StreamLink = {
	kind: "waiting",
	gen: 3,
	retryMs: 8000,
	waitMs: 4000,
};
const closed: StreamLink = { kind: "closed" };
const wait = (waitMs: number, retryMs: number): StreamLink => ({
	kind: "waiting",
	gen: 3,
	retryMs,
	waitMs,
});
const next = (retryMs: number): StreamLink => ({
	kind: "connecting",
	gen: 4,
	retryMs,
});

const table: [string, StreamLinkEvent, (StreamLink | null)[]][] = [
	["answer", { type: "answered", gen: 3 }, [open, null, null, null]],
	["late answer", { type: "answered", gen: 2 }, [null, null, null, null]],
	[
		"failure",
		{ type: "failed", gen: 3 },
		[wait(4000, 8000), wait(1000, 2000), null, null],
	],
	["late failure", { type: "failed", gen: 2 }, [null, null, null, null]],
	[
		"failure with a wait from the server",
		{ type: "failed", gen: 3, retryAfterMs: 9000 },
		[wait(9000, 15_000), wait(9000, 15_000), null, null],
	],
	["timer", { type: "timer" }, [null, null, next(8000), null]],
	["nudge", { type: "nudge" }, [next(1000), next(1000), next(1000), null]],
	["close", { type: "close" }, [closed, closed, closed, null]],
];

for (const [name, event, expected] of table)
	test(`the event stream on ${name}`, () => {
		expect(
			[connecting, open, waiting, closed].map((link) => linkNext(link, event)),
		).toEqual(expected);
	});

test("the waits double up to 15 s", () => {
	const waits: number[] = [];
	let link = firstLink;
	for (let i = 0; i < 6; i++) {
		if (link.kind === "closed") throw new Error("closed");
		link = linkNext(link, {
			type: "failed",
			gen: link.gen,
		})!;
		if (link.kind === "waiting") waits.push(link.waitMs);
		link = linkNext(link, { type: "timer" })!;
	}
	expect(waits).toEqual([1000, 2000, 4000, 8000, 15_000, 15_000]);
});

test("an invalid numeric delay uses the default retry interval", () => {
	expect(
		linkNext(connecting, { type: "failed", gen: 3, retryAfterMs: NaN }),
	).toEqual(wait(1000, 2000));
	expect(
		linkNext({ ...connecting, retryMs: NaN }, { type: "failed", gen: 3 }),
	).toEqual(wait(1000, 2000));
});

test("a link with no comparable generation cannot start another attempt", () => {
	expect(linkNext({ ...connecting, gen: NaN }, { type: "nudge" })).toBeNull();
});
