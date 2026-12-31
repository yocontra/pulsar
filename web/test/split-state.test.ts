import { expect, test } from "bun:test";
import type { Route } from "../src/lib/router.ts";
import {
	type SplitEvent,
	type SplitPane,
	type SplitState,
	splitTransition,
} from "../src/lib/split-state.ts";

const agent = (id: string): Route => ({ view: "agent", id }) as Route;
const pane = (id: string, page = id): SplitPane => ({ id, route: agent(page) });
const [a, b, c, d, e] = ["a", "b", "c", "d", "e"].map((id) => pane(id)) as [
	SplitPane,
	SplitPane,
	SplitPane,
	SplitPane,
	SplitPane,
];

const single: SplitState = {
	panes: [a],
	activeId: "a",
	layout: "horizontal",
	sizes: [100],
	maximizedId: null,
};
const two: SplitState = { ...single, panes: [a, b], sizes: [60, 40] };
const twoMax: SplitState = { ...two, maximizedId: "a" };
const full: SplitState = {
	...single,
	panes: [a, b, c, d],
	activeId: "d",
	sizes: [25, 25, 25, 25],
};
const thirds = [33.3, 33.3, 33.4];

const add: SplitEvent = { type: "add", pane: e, here: agent("here") };
const close = (id: string): SplitEvent => ({ type: "close", id });
const exit: SplitEvent = { type: "exit" };
const activate = (id: string): SplitEvent => ({ type: "activate", id });
const show = (id: string): SplitEvent => ({
	type: "show",
	pane: pane(id, "z"),
});
const grid: SplitEvent = { type: "layout", layout: "grid" };
const row: SplitEvent = { type: "layout", layout: "horizontal" };
const resize = (...sizes: number[]): SplitEvent => ({ type: "resize", sizes });
const maximize = (id: string): SplitEvent => ({ type: "toggle-maximize", id });

const table: [string, SplitState, SplitEvent, SplitState | null][] = [
	// The single pane takes the page on screen before the second one opens.
	[
		"single add",
		single,
		add,
		{
			...single,
			panes: [pane("a", "here"), e],
			activeId: "e",
			sizes: [50, 50],
		},
	],
	["single close", single, close("a"), null],
	["single exit", single, exit, null],
	["single activate", single, activate("a"), single],
	["single activate unknown", single, activate("x"), null],
	["single show", single, show("a"), { ...single, panes: [pane("a", "z")] }],
	["single layout", single, grid, { ...single, layout: "grid" }],
	["single resize", single, resize(100), single],
	["single maximize", single, maximize("a"), null],

	[
		"two add",
		two,
		add,
		{ ...two, panes: [a, b, e], activeId: "e", sizes: thirds },
	],
	[
		"two close active",
		two,
		close("a"),
		{ ...single, panes: [b], activeId: "b" },
	],
	["two close other", two, close("b"), single],
	["two close unknown", two, close("x"), null],
	["two exit", two, exit, single],
	["two activate", two, activate("b"), { ...two, activeId: "b" }],
	["two activate unknown", two, activate("x"), null],
	["two show", two, show("b"), { ...two, panes: [a, pane("b", "z")] }],
	["two show unknown", two, show("x"), null],
	["two layout", two, grid, { ...two, layout: "grid", sizes: [50, 50] }],
	["two same layout", two, row, null],
	["two resize", two, resize(30, 70), { ...two, sizes: [30, 70] }],
	["two resize too small", two, resize(5, 95), { ...two, sizes: [50, 50] }],
	["two resize count", two, resize(100), { ...two, sizes: [50, 50] }],
	["two maximize active", two, maximize("a"), twoMax],
	[
		"two maximize other",
		two,
		maximize("b"),
		{ ...two, activeId: "b", maximizedId: "b" },
	],
	["two maximize unknown", two, maximize("x"), null],

	[
		"maximized add",
		twoMax,
		add,
		{ ...two, panes: [a, b, e], activeId: "e", sizes: thirds },
	],
	[
		"maximized close",
		twoMax,
		close("a"),
		{ ...single, panes: [b], activeId: "b" },
	],
	["maximized exit", twoMax, exit, single],
	[
		"maximized activate",
		twoMax,
		activate("b"),
		{ ...two, activeId: "b", maximizedId: "b" },
	],
	[
		"maximized show",
		twoMax,
		show("a"),
		{ ...twoMax, panes: [pane("a", "z"), b] },
	],
	[
		"maximized layout",
		twoMax,
		grid,
		{ ...two, layout: "grid", sizes: [50, 50] },
	],
	["maximized resize", twoMax, resize(30, 70), { ...twoMax, sizes: [30, 70] }],
	["maximized restore", twoMax, maximize("a"), two],

	["full add", full, add, null],
	[
		"full close last",
		full,
		close("d"),
		{ ...full, panes: [a, b, c], activeId: "c", sizes: thirds },
	],
	[
		"full close other",
		full,
		close("b"),
		{ ...full, panes: [a, c, d], sizes: thirds },
	],
	["full exit", full, exit, { ...single, panes: [d], activeId: "d" }],
];

for (const [name, from, event, to] of table)
	test(name, () => expect(splitTransition(from, event)).toEqual(to));

test("the active pane is always open, and only it can be maximized", () => {
	const events = [
		add,
		exit,
		grid,
		row,
		resize(30, 70),
		...["a", "b", "c", "d"].flatMap((id) => [
			close(id),
			activate(id),
			show(id),
			maximize(id),
		]),
	];
	for (const from of [single, two, twoMax, full])
		for (const first of events)
			for (const second of events) {
				const mid = splitTransition(from, first) ?? from;
				// A real caller gives each new pane its own id.
				if (second === add && mid.panes.includes(e)) continue;
				const s = splitTransition(mid, second) ?? mid;
				expect(s.panes.map((p) => p.id)).toContain(s.activeId);
				expect([null, s.activeId]).toContain(s.maximizedId);
				expect(s.sizes).toHaveLength(s.panes.length);
			}
});
