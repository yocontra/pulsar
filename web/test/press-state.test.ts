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
const released: PressState = { kind: "released" };
const states = { idle, pressing, fired, released };

const events = {
	start: { type: "start", x: 10, y: 20, fingers: 1 },
	"second finger": { type: "start", x: 10, y: 20, fingers: 2 },
	"small move": { type: "move", x: 18, y: 12, slop: 8 },
	"move to the side": { type: "move", x: 19, y: 20, slop: 8 },
	"move down": { type: "move", x: 10, y: 29, slop: 8 },
	end: { type: "end" },
	timer: { type: "timer" },
	contextmenu: { type: "contextmenu" },
	click: { type: "click" },
} satisfies Record<string, PressEvent>;

const stay = Object.values(states).map((state) => ({ state }));
const [, , inFired, inReleased] = stay as [
	PressStep,
	PressStep,
	PressStep,
	PressStep,
];
const cancelled = [{ state: idle }, { state: idle }, inFired, inReleased];
// One row for each event: the result from idle, pressing, fired and released.
const table: Record<keyof typeof events, PressStep[]> = {
	start: stay.map(() => ({ state: pressing })),
	"second finger": cancelled,
	"small move": stay,
	"move to the side": cancelled,
	"move down": cancelled,
	end: [{ state: idle }, { state: idle }, inReleased, inReleased],
	timer: [
		{ state: idle },
		{ state: fired, effect: "open" },
		inFired,
		inReleased,
	],
	contextmenu: [
		// A right click: no finger is down, so the next click is a new one.
		{ state: idle, effect: "open" },
		{ state: fired, effect: "open" },
		// Android sends this for the long press that opened the menu.
		inFired,
		{ state: released, effect: "open" },
	],
	click: [
		{ state: idle },
		{ state: pressing },
		{ state: idle, effect: "swallow-click" },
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
