import { describe, expect, test } from "bun:test";
import {
	type LinkEvent,
	type LinkState,
	linkTransition,
} from "../src/extension-link-state.ts";

const idle: LinkState = { state: "idle" };
const bound: LinkState = { state: "bound" };
const unsupported: LinkState = { state: "unsupported" };
const stopped: LinkState = { state: "stopped" };
const connecting = (step: number): LinkState => ({ state: "connecting", step });
const waiting = (step: number): LinkState => ({ state: "waiting", step });
const no = null;

const STATES = [
	idle,
	connecting(0),
	connecting(1),
	connecting(10),
	bound,
	waiting(0),
	waiting(10),
	unsupported,
	stopped,
];

/** One column for each state, in the order of STATES. */
const TABLE: [LinkEvent, (LinkState | null)[]][] = [
	[
		{ type: "open" },
		[connecting(0), no, no, no, no, connecting(0), connecting(10), no, no],
	],
	[
		{ type: "timer" },
		[no, no, no, no, no, connecting(1), connecting(10), no, no],
	],
	[{ type: "bound" }, [no, bound, bound, bound, no, no, no, no, no]],
	[
		{ type: "failed", claimed: false },
		[no, waiting(0), waiting(1), waiting(10), no, no, no, no, no],
	],
	[
		{ type: "failed", claimed: true },
		[no, waiting(0), waiting(3), waiting(10), no, no, no, no, no],
	],
	[{ type: "lost" }, [no, no, no, no, waiting(0), no, no, no, no]],
	[
		{ type: "unsupported" },
		[no, unsupported, unsupported, unsupported, no, no, no, no, no],
	],
	[
		{ type: "stop" },
		[
			stopped,
			stopped,
			stopped,
			stopped,
			stopped,
			stopped,
			stopped,
			stopped,
			no,
		],
	],
];

describe("extension connection", () => {
	for (const [event, row] of TABLE)
		for (const [i, from] of STATES.entries()) {
			const to = row[i] ?? null;
			test(`${JSON.stringify(from)} + ${JSON.stringify(event)}`, () => {
				expect(linkTransition(from, event)).toEqual(to);
			});
		}
});
