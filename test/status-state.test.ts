import { expect, test } from "bun:test";
import {
	type StatusEvent,
	type StatusState,
	statusTransition,
} from "../src/service/status-state.ts";

const BUSY: StatusState = { kind: "busy" };
const IDLE: StatusState = { kind: "idle" };
const UNKNOWN: StatusState = { kind: "unknown" };
const GONE: StatusState = { kind: "gone" };
const settling = (next: "idle" | "unknown", at: number): StatusState => ({
	kind: "settling",
	next,
	at,
});
const quiet = (status: "idle" | "unknown", settle: boolean): StatusEvent => ({
	type: "quiet",
	status,
	at: 20,
	settle,
});

const EVENTS = {
	busy: { type: "busy" },
	idle: quiet("idle", true),
	unknown: quiet("unknown", true),
	idleNow: quiet("idle", false),
	unknownNow: quiet("unknown", false),
	settled: { type: "settled" },
	gone: { type: "gone" },
} satisfies Record<string, StatusEvent>;

type Row = Record<keyof typeof EVENTS, StatusState | null>;
const TABLE: [StatusState, Row][] = [
	[
		BUSY,
		{
			busy: BUSY,
			idle: settling("idle", 20),
			unknown: settling("unknown", 20),
			idleNow: IDLE,
			unknownNow: UNKNOWN,
			settled: null,
			gone: GONE,
		},
	],
	[
		settling("idle", 10),
		{
			busy: BUSY,
			idle: settling("idle", 10),
			unknown: settling("unknown", 10),
			idleNow: IDLE,
			unknownNow: UNKNOWN,
			settled: IDLE,
			gone: GONE,
		},
	],
	[
		settling("unknown", 10),
		{
			busy: BUSY,
			idle: settling("idle", 10),
			unknown: settling("unknown", 10),
			idleNow: IDLE,
			unknownNow: UNKNOWN,
			settled: UNKNOWN,
			gone: GONE,
		},
	],
	...([IDLE, UNKNOWN] as const).map((state): [StatusState, Row] => [
		state,
		{
			busy: BUSY,
			idle: IDLE,
			unknown: UNKNOWN,
			idleNow: IDLE,
			unknownNow: UNKNOWN,
			settled: null,
			gone: GONE,
		},
	]),
	[
		GONE,
		{
			busy: null,
			idle: null,
			unknown: null,
			idleNow: null,
			unknownNow: null,
			settled: null,
			gone: null,
		},
	],
];

test("each agent status takes each event as the table says", () => {
	for (const [state, row] of TABLE)
		for (const [name, event] of Object.entries(EVENTS))
			expect([state, name, statusTransition(state, event)]).toEqual([
				state,
				name,
				row[name as keyof Row],
			]);
});
