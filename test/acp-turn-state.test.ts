import { expect, test } from "bun:test";
import {
	canStopTurn,
	nextTurn,
	type QueueGate,
	queueAction,
	type TurnEvent,
	type TurnPhase,
} from "../src/harnesses/acp-turn-state.ts";

type Phase = TurnPhase | "idle";
type Action = ReturnType<typeof queueAction>;
type Row = Record<TurnEvent, Phase | null>;
const none: Row = {
	start: null,
	sent: null,
	answered: null,
	"steer-started": null,
	"steer-ended": null,
	output: null,
	quiet: null,
	finished: null,
};
const detached: Row = {
	...none,
	output: "detached",
	quiet: "detached-ended",
	finished: "idle",
};

test("an ACP turn follows its phases and refuses every other event", () => {
	const table: Record<Phase, Row> = {
		idle: { ...none, start: "preparing", output: "detached" },
		preparing: { ...none, sent: "running", answered: "settling" },
		running: { ...none, answered: "settling" },
		settling: { ...none, "steer-started": "steered", finished: "idle" },
		steered: { ...none, "steer-ended": "settling" },
		detached,
		"detached-ended": detached,
	};
	for (const [phase, row] of Object.entries(table))
		for (const [event, next] of Object.entries(row))
			expect([
				phase,
				event,
				nextTurn(phase as Phase, event as TurnEvent),
			]).toEqual([phase, event, next]);
});

test("a queued prompt starts only while idle and steers only a running prompt", () => {
	const table: Record<Phase, [open: Action, cancelled: Action, stop: boolean]> =
		{
			idle: ["start", "start", false],
			preparing: ["wait", "wait", false],
			running: ["steer", "wait", true],
			settling: ["wait", "wait", false],
			steered: ["wait", "wait", true],
			detached: ["wait", "wait", true],
			"detached-ended": ["wait", "wait", true],
		};
	const closed: Partial<QueueGate>[] = [
		{ ready: false },
		{ stopping: true },
		{ switchingConfig: true },
		{ steering: true },
	];
	for (const [key, [open, cancelled, stop]] of Object.entries(table)) {
		const phase = key as Phase;
		const gate: QueueGate = {
			ready: true,
			stopping: false,
			switchingConfig: false,
			steering: false,
			phase,
			cancelled: false,
		};
		expect([
			phase,
			queueAction(gate),
			queueAction({ ...gate, cancelled: true }),
			canStopTurn(phase === "idle" ? undefined : phase),
		]).toEqual([phase, open, cancelled, stop]);
		for (const c of closed)
			expect([phase, c, queueAction({ ...gate, ...c })]).toEqual([
				phase,
				c,
				"wait",
			]);
	}
});
