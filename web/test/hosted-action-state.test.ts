import { expect, test } from "bun:test";
import {
	type HostedActionEvent,
	type HostedActionState,
	type HostedSubmission,
	isBusy,
	isCheck,
	nextHostedAction,
	submissionOf,
} from "../src/features/hosted/hosted-action-state.ts";

const submission: HostedSubmission = {
	machine: "studio",
	params: {
		nonce: "2b0f4f0e-6a0c-4a55-9d0f-6f3c2f4f8a11",
		prompt: "Fix the build",
		provider: "cursor",
		action: "follow-up",
		id: "task-1",
	},
};
const draft = { kind: "draft" } as const;
const missing = { kind: "missing", submission } as const;
const unknown = { kind: "unknown", submission, answered: false } as const;
const unsure = { kind: "unknown", submission, answered: true } as const;
const sending = { kind: "sending", submission } as const;
const taken = { state: "accepted", id: "task-2" } as const;
const refusal = { state: "rejected", status: 409 } as const;
const accepted = { kind: "accepted", receipt: taken } as const;
const rejected = { kind: "draft", rejected: refusal } as const;

const states = {
	draft,
	rejected,
	starting: { kind: "starting", from: draft },
	"starting again": { kind: "starting", from: missing },
	sending,
	unknown,
	checking: { kind: "checking", from: unknown },
	missing,
	accepted,
} satisfies Record<string, HostedActionState>;

const events = {
	submit: { type: "submit" },
	posted: { type: "posted", submission },
	accepted: { type: "receipt", receipt: taken },
	rejected: { type: "receipt", receipt: refusal },
	"not found": { type: "receipt", receipt: { state: "not-found" } },
	unknown: { type: "receipt", receipt: { state: "unknown" } },
	refused: { type: "refused" },
	failed: { type: "failed" },
	again: { type: "again" },
} satisfies Record<string, HostedActionEvent>;

const no = null;
// One column for each event, in the order of `events`.
const table: Record<keyof typeof states, (HostedActionState | null)[]> = {
	draft: [states.starting, no, no, no, no, no, no, no, no],
	rejected: [
		{ kind: "starting", from: rejected },
		no,
		no,
		no,
		no,
		no,
		no,
		no,
		no,
	],
	starting: [no, sending, no, no, no, no, no, draft, no],
	"starting again": [no, sending, no, no, no, no, no, missing, no],
	sending: [
		no,
		sending,
		accepted,
		rejected,
		missing,
		unsure,
		draft,
		unknown,
		no,
	],
	unknown: [states.checking, no, no, no, no, no, no, no, no],
	checking: [no, no, accepted, rejected, missing, unsure, no, unknown, no],
	missing: [states["starting again"], no, no, no, no, no, no, no, no],
	accepted: [no, no, no, no, no, no, no, no, draft],
};

for (const [from, row] of Object.entries(table))
	for (const [i, [name, event]] of Object.entries(events).entries())
		test(`hosted action: ${from} + ${name}`, () => {
			expect(
				nextHostedAction(states[from as keyof typeof states], event),
			).toEqual(row[i]!);
		});

const named = (match: (state: HostedActionState) => unknown) =>
	Object.entries(states)
		.filter(([, state]) => match(state))
		.map(([name]) => name);

test("hosted action: what each state allows", () => {
	expect(named(isBusy)).toEqual([
		"starting",
		"starting again",
		"sending",
		"checking",
	]);
	expect(named(submissionOf)).toEqual([
		"starting again",
		"sending",
		"unknown",
		"checking",
		"missing",
	]);
});

test("hosted action: the first request is not a status check", () => {
	expect(named(isCheck)).toEqual(["unknown", "checking"]);
});

test("hosted action: a cancelled proof means that nothing was accepted", () => {
	const cancel = (from: HostedActionState) =>
		nextHostedAction(from, { type: "cancelled" });
	expect(cancel(states.starting)).toEqual(draft);
	expect(cancel(states["starting again"])).toEqual(missing);
	expect(cancel(sending)).toEqual(draft);
	expect(cancel(states.checking)).toEqual(unknown);
	for (const from of [draft, unknown, missing, accepted])
		expect(cancel(from)).toBeNull();
});
