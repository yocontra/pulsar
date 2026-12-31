import { expect, test } from "bun:test";
import type { SendResult } from "../src/api/types.ts";
import {
	SEND_IDLE,
	type SendEvent,
	type SendNote,
	type SendState,
	sendTransition,
} from "../src/components/composer/send-state.ts";

const dry = { total: 3, resolveToken: "t" } as SendResult;
const newer = { total: 9, resolveToken: "u" } as SendResult;
const failed: SendNote = {
	kind: "error",
	text: "no",
	retry: { ids: ["a"], body: "hi" },
};
const ran: SendNote = { kind: "ran", command: "/compact" };

const idle = (op: number, note: SendNote | null = null): SendState => ({
	kind: "idle",
	op,
	note,
});
const checking = (op: number): SendState => ({ kind: "checking", op });
const sending = (op: number): SendState => ({ kind: "sending", op });
const confirm = (op: number, d = dry, drift = false): SendState => ({
	kind: "confirm",
	op,
	dry: d,
	drift,
});

// Every state is in operation 4. The note is what an earlier step left.
const STATES = [idle(4, failed), checking(4), confirm(4), sending(4)];
const no = null;

// One column for each state, in the order of STATES.
const TABLE: [SendEvent, (SendState | null)[]][] = [
	[{ type: "reset" }, [idle(5), idle(5), idle(5), idle(5)]],
	[
		{ type: "refuse", text: "files" },
		[idle(4, { kind: "error", text: "files" }), no, no, no],
	],
	[{ type: "check" }, [checking(5), no, no, no]],
	[{ type: "send" }, [sending(5), sending(4), sending(4), no]],
	[{ type: "shown", op: 4 }, [no, no, no, idle(4)]],
	[
		{ type: "ask", op: 4, dry: newer },
		[confirm(4, newer, true), confirm(4, newer), no, confirm(4, newer, true)],
	],
	[{ type: "cancel" }, [no, no, idle(4), no]],
	[
		{ type: "end", op: 4, note: ran },
		[idle(4, failed), idle(4, ran), idle(4, ran), idle(4, ran)],
	],
	// Answers of an operation that is no longer the newest one.
	[{ type: "shown", op: 3 }, [no, no, no, no]],
	[{ type: "ask", op: 3, dry: newer }, [no, no, no, no]],
	[{ type: "end", op: 3, note: ran }, [no, no, no, no]],
];

for (const [event, next] of TABLE)
	test(`the composer on ${event.type}${"op" in event ? ` of operation ${event.op}` : ""}`, () => {
		expect(STATES.map((state) => sendTransition(state, event))).toEqual(next);
	});

test("the first reset of a new composer changes nothing", () => {
	expect(sendTransition(SEND_IDLE, { type: "reset" })).toBe(SEND_IDLE);
});

const run = (...events: SendEvent[]) =>
	events.reduce<SendState>((state, event) => {
		const next = sendTransition(state, event);
		if (!next) throw new Error(`${event.type} refused in ${state.kind}`);
		return next;
	}, SEND_IDLE);

test("the receipt of a message does not end the command that came after it", () => {
	const command = run(
		{ type: "send" },
		{ type: "shown", op: 1 },
		{ type: "send" },
	);
	expect(command).toEqual(sending(2));
	expect(
		sendTransition(command, { type: "end", op: 1, note: null }),
	).toBeNull();
	expect(sendTransition(command, { type: "ask", op: 1, dry })).toBeNull();
});
