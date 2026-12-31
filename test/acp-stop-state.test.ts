import { expect, test } from "bun:test";
import {
	nextStop,
	type StopEvent,
	type StopState,
} from "../src/harnesses/acp-stop-state.ts";

const EVENTS = {
	send: { type: "send" },
	cancelled: { type: "ended", reason: "cancelled" },
	completed: { type: "ended", reason: "end_turn" },
	endedSilently: { type: "ended", reason: "" },
	timeout: { type: "timeout" },
	rejected: { type: "rejected" },
} satisfies Record<string, StopEvent>;
type Row = Record<keyof typeof EVENTS, StopState | null>;
const none: Row = {
	send: null,
	cancelled: null,
	completed: null,
	endedSilently: null,
	timeout: null,
	rejected: null,
};

const TABLE: [StopState, Row][] = [
	[{ at: "idle" }, { ...none, send: { at: "sent" } }],
	[
		{ at: "sent" },
		{
			send: null,
			cancelled: { at: "answered", result: "interrupted" },
			completed: { at: "answered", result: "not-running" },
			endedSilently: { at: "answered", result: "pending" },
			timeout: { at: "answered", result: "pending" },
			rejected: { at: "failed" },
		},
	],
	[{ at: "answered", result: "pending" }, none],
	[{ at: "answered", result: "interrupted" }, none],
	[{ at: "failed" }, none],
];

test("a Stop is sent once and keeps its first answer", () => {
	for (const [from, row] of TABLE)
		for (const [name, event] of Object.entries(EVENTS))
			expect([from, name, nextStop(from, event)]).toEqual([
				from,
				name,
				row[name as keyof Row],
			]);
});
