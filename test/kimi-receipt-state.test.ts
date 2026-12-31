import { expect, test } from "bun:test";
import {
	nextPromptReceipt,
	type PromptReceipt,
	type PromptReceiptEvent,
} from "../src/harnesses/kimi-receipt-state.ts";

const EVENTS = {
	running: { type: "seen", sameTurn: true, ended: false },
	ended: { type: "seen", sameTurn: true, ended: true },
	otherRunning: { type: "seen", sameTurn: false, ended: false },
	otherEnded: { type: "seen", sameTurn: false, ended: true },
	expired: { type: "expired" },
	failed: { type: "failed" },
} satisfies Record<string, PromptReceiptEvent>;
type Row = Record<keyof typeof EVENTS, PromptReceipt | null>;

const placed: PromptReceipt = { at: "placed" };
const completed: PromptReceipt = { at: "completed" };
const misplaced: PromptReceipt = { at: "misplaced" };
const failed: PromptReceipt = { at: "failed" };
const final: Row = {
	running: null,
	ended: null,
	otherRunning: null,
	otherEnded: null,
	expired: null,
	failed: null,
};

const TABLE: [PromptReceipt, Row][] = [
	[
		{ at: "submitted", steer: false },
		{
			running: placed,
			ended: completed,
			otherRunning: placed,
			otherEnded: completed,
			expired: failed,
			failed,
		},
	],
	[
		{ at: "submitted", steer: true },
		{
			running: completed,
			ended: completed,
			otherRunning: misplaced,
			otherEnded: misplaced,
			expired: failed,
			failed,
		},
	],
	[
		placed,
		{
			running: null,
			ended: completed,
			otherRunning: null,
			otherEnded: completed,
			// The time limit is only for the placement.
			expired: null,
			failed,
		},
	],
	[completed, final],
	[misplaced, final],
	[failed, final],
];

test("a Kimi receipt goes from submitted to placed to one final state", () => {
	for (const [from, row] of TABLE)
		for (const [name, event] of Object.entries(EVENTS))
			expect([from, name, nextPromptReceipt(from, event)]).toEqual([
				from,
				name,
				row[name as keyof Row],
			]);
});
