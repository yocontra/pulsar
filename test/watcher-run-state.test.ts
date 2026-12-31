import { expect, test } from "bun:test";
import {
	type WatcherRunEvent,
	type WatcherRunState,
	watcherRunTransition,
} from "../src/service/watcher-run-state.ts";

const first: WatcherRunState = {
	phase: "waiting",
	attempts: 0,
	lastError: null,
};
const again: WatcherRunState = {
	phase: "waiting",
	attempts: 2,
	lastError: "boom",
};
const running: WatcherRunState = { phase: "running", attempts: 2 };
const finished: WatcherRunState = {
	phase: "finished",
	attempts: 2,
	status: "ok",
	detail: null,
};
const STATES = [first, again, running, finished];

const result = (
	status: "ok" | "skipped" | "error" | "failed",
	detail: string | null,
	attemptsLeft: boolean,
): WatcherRunEvent => ({ type: "result", status, detail, attemptsLeft });
const end = (
	status: "ok" | "skipped" | "failed",
	detail: string | null,
	attempts = 2,
): WatcherRunState => ({ phase: "finished", attempts, status, detail });
const no = null;

// One column for each state, in the order of STATES.
const TABLE: [WatcherRunEvent, (WatcherRunState | null)[]][] = [
	[
		{ type: "start" },
		[
			{ phase: "running", attempts: 1 },
			{ phase: "running", attempts: 3 },
			no,
			no,
		],
	],
	[
		{ type: "stop" },
		[
			end("failed", "watcher execution failed", 0),
			end("failed", "boom"),
			no,
			no,
		],
	],
	[result("ok", "sent", true), [no, no, end("ok", "sent"), no]],
	[result("ok", null, false), [no, no, end("ok", null), no]],
	[result("skipped", "busy", true), [no, no, end("skipped", "busy"), no]],
	[result("error", "boom", true), [no, no, again, no]],
	[
		result("error", null, true),
		[no, no, { phase: "waiting", attempts: 2, lastError: "error" }, no],
	],
	[result("error", "boom", false), [no, no, end("failed", "boom"), no]],
	[result("failed", "bad", true), [no, no, end("failed", "bad"), no]],
	[result("failed", null, false), [no, no, end("failed", "failed"), no]],
];

for (const [event, row] of TABLE)
	test(`watcher run + ${JSON.stringify(event)}`, () => {
		for (const [i, state] of STATES.entries())
			expect(watcherRunTransition(state, event)).toEqual(row[i] ?? null);
	});
