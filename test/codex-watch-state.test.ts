import { expect, test } from "bun:test";
import {
	nextWatchLink,
	RECONNECT_MS,
	type WatchLink,
	type WatchLinkEvent,
} from "../src/harnesses/codex-watch-state.ts";

const NOW = 1_000_000;
const EVENTS = {
	dial: { type: "dial", now: NOW },
	upgraded: { type: "upgraded" },
	initialized: { type: "initialized" },
	lost: { type: "lost", now: NOW },
} satisfies Record<string, WatchLinkEvent>;
type Row = Record<keyof typeof EVENTS, WatchLink | null>;

const failed: WatchLink = { at: "down", failedAt: NOW };
const none: Row = { dial: null, upgraded: null, initialized: null, lost: null };
const TABLE: [WatchLink, Row][] = [
	[
		{ at: "down", failedAt: 0 },
		{ ...none, dial: { at: "dialing" } },
	],
	[
		{ at: "down", failedAt: NOW - RECONNECT_MS },
		{ ...none, dial: { at: "dialing" } },
	],
	[{ at: "down", failedAt: NOW - RECONNECT_MS + 1 }, none],
	[
		{ at: "dialing" },
		{ ...none, upgraded: { at: "handshaking" }, lost: failed },
	],
	[
		{ at: "handshaking" },
		{ ...none, initialized: { at: "ready" }, lost: failed },
	],
	[{ at: "ready" }, { ...none, lost: { at: "down", failedAt: 0 } }],
];

test("a Codex watch dials, shakes hands, and reconnects after a delay", () => {
	for (const [from, row] of TABLE)
		for (const [name, event] of Object.entries(EVENTS))
			expect([from, name, nextWatchLink(from, event)]).toEqual([
				from,
				name,
				row[name as keyof Row],
			]);
});
