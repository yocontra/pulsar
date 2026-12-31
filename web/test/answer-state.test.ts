import { expect, test } from "bun:test";
import {
	type AnswerEvent,
	type AnswerState,
	isExpired,
	nextAnswer,
} from "../src/approval/answer-state.ts";

const states = {
	idle: { kind: "idle" },
	failed: { kind: "failed", error: "Offline" },
	elsewhere: { kind: "elsewhere" },
	prove: { kind: "prove", decision: "deny" },
	sign: { kind: "sign", decision: "deny" },
	send: { kind: "send", decision: "deny" },
	answered: { kind: "answered", text: "Denied", state: "denied" },
} satisfies Record<string, AnswerState>;

const events = {
	answer: { type: "answer", decision: "allow-once" },
	prove: { type: "step", step: "prove" },
	sign: { type: "step", step: "sign" },
	send: { type: "step", step: "send" },
	proved: { type: "proved" },
	failed: { type: "failed", error: "Cancelled" },
	elsewhere: { type: "elsewhere" },
	outcome: { type: "outcome", text: "Allowed", state: "allowed" },
} satisfies Record<string, AnswerEvent>;

const started: AnswerState = { kind: "send", decision: "allow-once" };
const cancelled: AnswerState = { kind: "failed", error: "Cancelled" };
const allowed: AnswerState = {
	kind: "answered",
	text: "Allowed",
	state: "allowed",
};
const no = null;

// One column for each event, in the order of `events`.
const table: Record<keyof typeof states, (AnswerState | null)[]> = {
	idle: [started, no, no, no, no, no, no, allowed],
	failed: [started, no, no, no, no, no, no, allowed],
	elsewhere: [started, no, no, no, no, no, no, allowed],
	prove: [
		no,
		states.prove,
		states.sign,
		states.send,
		states.send,
		cancelled,
		states.elsewhere,
		allowed,
	],
	sign: [
		no,
		states.prove,
		states.sign,
		states.send,
		no,
		cancelled,
		states.elsewhere,
		allowed,
	],
	send: [
		no,
		states.prove,
		states.sign,
		states.send,
		no,
		cancelled,
		states.elsewhere,
		allowed,
	],
	// A late step or failure does not hide the outcome.
	answered: [no, no, no, no, no, no, no, allowed],
};

for (const [from, row] of Object.entries(table))
	for (const [i, [name, event]] of Object.entries(events).entries())
		test(`answer: ${from} + ${name}`, () => {
			expect(nextAnswer(states[from as keyof typeof states], event)).toEqual(
				row[i]!,
			);
		});

test("a card does not expire while its answer is on the way", () => {
	const expired = Object.entries(states)
		.filter(([, state]) => isExpired(state, 0))
		.map(([name]) => name);
	expect(expired).toEqual(["idle", "failed", "elsewhere"]);
	expect(isExpired(states.idle, 1)).toBe(false);
});
