import { expect, test } from "bun:test";
import {
	nextSensitive,
	type SensitiveEvent,
	type SensitiveState,
} from "../src/features/launch/sensitive-state.ts";

type View = { id: string; version: number };
type State = SensitiveState<View>;
type Event = SensitiveEvent<View>;

const old: View = { id: "a", version: 3 };
const fresh: View = { id: "a", version: 4 };
const other: View = { id: "b", version: 9 };

const list: State = { kind: "list", seq: 2, busy: false };
const listBusy: State = { ...list, busy: true };
const open: State = { kind: "session", seq: 2, busy: false, view: old };
const openBusy: State = { ...open, busy: true };

const cases: [string, State, Event, State | null][] = [
	["action", list, { type: "action" }, { ...listBusy, seq: 3 }],
	["action", listBusy, { type: "action" }, { ...listBusy, seq: 3 }],
	["action", open, { type: "action" }, { ...openBusy, seq: 3 }],
	["action", openBusy, { type: "action" }, { ...openBusy, seq: 3 }],

	["done without a view", list, { type: "action-done", seq: 2 }, null],
	["done without a view", listBusy, { type: "action-done", seq: 2 }, list],
	["done without a view", open, { type: "action-done", seq: 2 }, null],
	["done without a view", openBusy, { type: "action-done", seq: 2 }, open],
	[
		"done with a view",
		listBusy,
		{ type: "action-done", seq: 2, view: old },
		open,
	],
	[
		"done with a view",
		openBusy,
		{ type: "action-done", seq: 2, view: fresh },
		{ ...open, view: fresh },
	],
	["closed", openBusy, { type: "action-done", seq: 2, view: "closed" }, list],
	["an older action", openBusy, { type: "action-done", seq: 1 }, null],
	[
		"an older action with a view",
		listBusy,
		{ type: "action-done", seq: 1, view: old },
		null,
	],

	["read", list, { type: "read", seq: 2, view: fresh }, null],
	["read", listBusy, { type: "read", seq: 2, view: fresh }, null],
	[
		"read",
		open,
		{ type: "read", seq: 2, view: fresh },
		{ ...open, view: fresh },
	],
	[
		"read",
		openBusy,
		{ type: "read", seq: 2, view: fresh },
		{ ...openBusy, view: fresh },
	],
	["a read from before", open, { type: "read", seq: 1, view: fresh }, null],
	[
		"a read of another session",
		open,
		{ type: "read", seq: 2, view: other },
		null,
	],

	[
		"a read that is older than the view",
		{ ...open, view: fresh },
		{ type: "read", seq: 2, view: old },
		null,
	],
	[
		"a read of the same version",
		open,
		{ type: "read", seq: 2, view: old },
		open,
	],

	["ended", list, { type: "ended", seq: 2 }, null],
	["ended", listBusy, { type: "ended", seq: 2 }, null],
	["ended", open, { type: "ended", seq: 2 }, list],
	["ended", openBusy, { type: "ended", seq: 2 }, listBusy],
	["an end from before", open, { type: "ended", seq: 1 }, null],
];

for (const [i, [name, from, event, to]] of cases.entries())
	test(`sensitive ${i}: ${from.kind}${from.busy ? " busy" : ""} + ${name}`, () => {
		expect(nextSensitive(from, event)).toEqual(to);
	});
