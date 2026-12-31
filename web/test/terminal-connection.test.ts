import { expect, test } from "bun:test";
import {
	type TerminalEvent,
	type TerminalState,
	terminalTransition,
} from "../src/terminal/connection-state.ts";

const connecting: TerminalState = { kind: "connecting" };
const live: TerminalState = { kind: "live" };
const exited: TerminalState = { kind: "exited", code: 1 };
const error: TerminalState = { kind: "error", text: "Check the terminal." };

const open: TerminalEvent = { type: "open" };
const ready: TerminalEvent = { type: "ready" };
const exit: TerminalEvent = { type: "exit", code: 0 };
const fail: TerminalEvent = { type: "fail", text: "Connection lost." };
const ended: TerminalState = { kind: "exited", code: 0 };
const lost: TerminalState = { kind: "error", text: "Connection lost." };

const table: [TerminalState, TerminalEvent, TerminalState | null][] = [
	[connecting, open, connecting],
	[connecting, ready, live],
	[connecting, exit, ended],
	[connecting, fail, lost],
	[live, open, connecting],
	[live, ready, null],
	[live, exit, ended],
	[live, fail, lost],
	[exited, open, connecting],
	[exited, ready, null],
	[exited, exit, ended],
	[exited, fail, lost],
	[error, open, connecting],
	[error, ready, null],
	[error, exit, ended],
	[error, fail, lost],
];

for (const [from, event, to] of table)
	test(`${from.kind} ${event.type}`, () =>
		expect(terminalTransition(from, event)).toEqual(to));
