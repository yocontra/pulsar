import { expect, test } from "bun:test";
import {
	nextPress,
	type PressEvent,
	type PressState,
	type PressStep,
} from "../src/mobile/press-state.ts";

const idle: PressState = { kind: "idle" };
const pressing: PressState = { kind: "pressing", x: 10, y: 20 };
const fired: PressState = { kind: "fired" };
const states = { idle, pressing, fired };

const events = {
	start: { type: "start", x: 10, y: 20 },
	"small move": { type: "move", x: 18, y: 12, slop: 8 },
	"move to the side": { type: "move", x: 19, y: 20, slop: 8 },
	"move down": { type: "move", x: 10, y: 29, slop: 8 },
	end: { type: "end" },
	timer: { type: "timer" },
	contextmenu: { type: "contextmenu" },
	click: { type: "click" },
} satisfies Record<string, PressEvent>;

// One row for each event: the result from idle, pressing and fired.
const table: Record<keyof typeof events, PressStep[]> = {
	start: [{ state: pressing }, { state: pressing }, { state: pressing }],
	"small move": [{ state: idle }, { state: pressing }, { state: fired }],
	"move to the side": [{ state: idle }, { state: idle }, { state: fired }],
	"move down": [{ state: idle }, { state: idle }, { state: fired }],
	end: [{ state: idle }, { state: idle }, { state: fired }],
	timer: [{ state: idle }, { state: fired, effect: "open" }, { state: fired }],
	contextmenu: [
		{ state: idle, effect: "open" },
		{ state: idle, effect: "open" },
		{ state: fired, effect: "open" },
	],
	click: [
		{ state: idle },
		{ state: pressing },
		{ state: idle, effect: "swallow-click" },
	],
};

for (const [name, row] of Object.entries(table))
	for (const [i, [from, state]] of Object.entries(states).entries())
		test(`long press: ${from} + ${name}`, () => {
			expect(nextPress(state, events[name as keyof typeof events])).toEqual(
				row[i]!,
			);
		});
