import { expect, test } from "bun:test";
import {
	clamp,
	type Gesture,
	type GestureEffect,
	type GestureEvent,
	nextGesture,
} from "../src/session/lightbox-gesture.ts";

const fit = { scale: 1, x: 0, y: 0 };
const zoomed = { scale: 2, x: 5, y: 6 };
const at = (id: number, x: number, y = 0) => ({ id, x, y });

const none: Gesture = { kind: "none" };
const one: Extract<Gesture, { kind: "one" }> = {
	kind: "one",
	finger: at(1, 100),
	start: at(1, 100),
	view: fit,
	moved: false,
	pinched: false,
};
const pan: Gesture = { ...one, view: zoomed };
const rest: Gesture = { ...one, moved: true, pinched: true };
const pinch: Extract<Gesture, { kind: "pinch" }> = {
	kind: "pinch",
	fingers: [at(1, 100), at(2, 200)],
	distance: 100,
	scale: 2,
	moved: false,
};

const down = (id: number, x: number, view = fit): GestureEvent => ({
	type: "down",
	finger: at(id, x),
	view,
});
const move = (id: number, x: number): GestureEvent => ({
	type: "move",
	finger: at(id, x),
});
const up = (
	id: number,
	x: number,
	beside = false,
	view = fit,
): GestureEvent => ({
	type: "up",
	finger: at(id, x),
	view,
	beside,
});
const cancel: GestureEvent = { type: "cancel" };

type Result = [Gesture, GestureEffect?] | null;
const cases: [string, Gesture, GestureEvent, Result][] = [
	["first finger", none, down(1, 100), [one]],
	["a move with no finger down", none, move(1, 100), null],
	["a release with no finger down", none, up(1, 100), null],
	["a cancel with no finger down", none, cancel, [none]],

	["the same finger again", { ...one, moved: true }, down(1, 100), [one]],
	["second finger", one, down(2, 200, zoomed), [pinch]],
	[
		"second finger, after the first one moved",
		{ ...one, finger: at(1, 150), moved: true },
		down(2, 200, zoomed),
		[{ ...pinch, fingers: [at(1, 150), at(2, 200)], distance: 50 }],
	],
	["a small move", one, move(1, 104), [{ ...one, finger: at(1, 104) }]],
	[
		"a move of an image that fits",
		one,
		move(1, 105),
		[{ ...one, finger: at(1, 105), moved: true }],
	],
	[
		"a move of a zoomed image",
		pan,
		move(1, 110),
		[
			{ ...pan, finger: at(1, 110), moved: true },
			{ type: "pan", view: { scale: 2, x: 15, y: 6 } },
		],
	],
	["a move of another finger", one, move(2, 150), null],
	["a tap", one, up(1, 100), [none, { type: "tap" }]],
	["a tap beside the image", one, up(1, 100, true), [none, { type: "close" }]],
	[
		"a drag that ends beside the image",
		{ ...one, moved: true },
		up(1, 120, true),
		[none],
	],
	[
		"a swipe to the left",
		{ ...one, moved: true },
		up(1, 39),
		[none, { type: "swipe", by: 1 }],
	],
	[
		"a swipe to the right",
		{ ...one, moved: true },
		up(1, 161),
		[none, { type: "swipe", by: -1 }],
	],
	["a short swipe", { ...one, moved: true }, up(1, 160), [none]],
	["the end of a pan", { ...pan, moved: true }, up(1, 200), [none]],
	["a release of another finger", one, up(2, 100), null],
	["a cancel", one, cancel, [none]],

	["the last finger of a pinch, far away", rest, up(1, 300), [none]],
	[
		"the last finger of a pinch that did not move",
		{ ...rest, moved: false },
		up(1, 100, true),
		[none, { type: "tap" }],
	],

	[
		"a pinch out",
		pinch,
		move(2, 250),
		[
			{ ...pinch, fingers: [at(1, 100), at(2, 250)], moved: true },
			{ type: "zoom", scale: 3 },
		],
	],
	[
		"a pinch out, past the limit",
		pinch,
		move(1, -900),
		[
			{ ...pinch, fingers: [at(1, -900), at(2, 200)], moved: true },
			{ type: "zoom", scale: 6 },
		],
	],
	[
		"a pinch in, past the limit",
		pinch,
		move(2, 110),
		[
			{ ...pinch, fingers: [at(1, 100), at(2, 110)], moved: true },
			{ type: "zoom", scale: 1 },
		],
	],
	["third finger", pinch, down(3, 300), null],
	["a move of a third finger", pinch, move(3, 400), null],
	["a release of a third finger", pinch, up(3, 400), null],
	[
		"the first finger leaves",
		{ ...pinch, moved: true },
		up(1, 100, false, zoomed),
		[
			{
				kind: "one",
				finger: at(2, 200),
				start: at(2, 200),
				view: zoomed,
				moved: true,
				pinched: true,
			},
		],
	],
	[
		"the second finger leaves",
		{ ...pinch, moved: true },
		up(2, 200, false, zoomed),
		[{ ...rest, view: zoomed }],
	],
	["a cancel of a pinch", pinch, cancel, [none]],
];

for (const [name, from, event, result] of cases)
	test(`image viewer: ${name}`, () => {
		const step = nextGesture(from, event);
		expect(step && [step.gesture, step.effect]).toEqual(
			result && [result[0], result[1]],
		);
	});

test("an indeterminate zoom value returns to the lower limit", () => {
	expect(clamp(NaN, 1, 6)).toBe(1);
});
