import { describe, expect, test } from "bun:test";
import {
	type FlushEvent,
	type FlushState,
	flushTransition,
} from "../src/federation/flush-state.ts";

const TABLE: [FlushState, FlushEvent, FlushState | null][] = [
	["idle", "request", "running"],
	["running", "request", "again"],
	["again", "request", "again"],
	["idle", "end", null],
	["running", "end", "idle"],
	["again", "end", "idle"],
];

describe("outbox flush", () => {
	for (const [from, event, to] of TABLE)
		test(`${from} + ${event} = ${to ?? "refused"}`, () => {
			expect(flushTransition(from, event)).toBe(to);
		});
});
