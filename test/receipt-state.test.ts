import { expect, test } from "bun:test";
import { type ReceiptEvent, receiptTransition } from "../src/receipt-state.ts";
import { Store } from "../src/store.ts";
import {
	CLOSED_REQUEST_STATES,
	type Receipt,
	type ReceiptState,
} from "../src/types.ts";

// Columns: q queued, h held, s sent, d delivered, r read, a acked, R replied,
// D done, n nacked, x refused, f failed, e expired, X dead, w withdrawn, u unknown.
const LETTER: Record<string, ReceiptState> = {
	q: "queued",
	h: "held",
	s: "sent",
	d: "delivered",
	r: "read",
	a: "acked",
	R: "replied",
	D: "done",
	n: "nacked",
	x: "refused",
	f: "failed",
	e: "expired",
	X: "dead",
	w: "withdrawn",
	u: "unknown",
};
const STATES = Object.values(LETTER);
const states = (letters: string) => [...letters].map((c) => LETTER[c]!);

/** Reports for the same attempt. `late` is allowed only when the report is not older. */
const SAME: Record<ReceiptState, { any: string; late?: string }> = {
	queued: { any: "qhsdraRDnxfeXwu" },
	held: { any: "qhsdraRDnxfeXwu" },
	sent: { any: "qhsdraRDnxfeXwu" },
	delivered: { any: "qhsdraRDnxfeXw" },
	read: { any: "qhsdraRDnxfeXw" },
	acked: { any: "qhaRDnxfeXw" },
	replied: { any: "D" },
	done: { any: "" },
	nacked: { any: "" },
	refused: { any: "" },
	failed: { any: "qhsdraRDnxfeXwu" },
	expired: { any: "" },
	dead: { any: "" },
	withdrawn: { any: "" },
	unknown: { any: "", late: "draRD" },
};

const OTHER: {
	type: Exclude<ReceiptEvent["type"], "report">;
	from: string;
	to: ReceiptState;
}[] = [
	{ type: "inbox_read", from: "qhd", to: "read" },
	{ type: "reply", from: "qhsdraRfu", to: "replied" },
	{ type: "withdraw", from: "qh", to: "withdrawn" },
	{ type: "transcript_confirmed", from: "s", to: "delivered" },
	{ type: "provider_reserved", from: "qs", to: "sent" },
	{ type: "provider_released", from: "qhsdraRDnxfeXwu", to: "queued" },
	{ type: "provider_confirmed", from: "su", to: "delivered" },
	{ type: "daemon_restarted", from: "s", to: "unknown" },
];

const receipt = (over: Partial<Receipt>): Receipt => ({
	messageId: "m",
	agentId: "a",
	agentName: "a",
	state: "queued",
	via: null,
	detail: null,
	updatedAt: 1000,
	attempt: 2,
	...over,
});

test("each receipt state takes only the reports in the table, in the function and in SQL", () => {
	const store = new Store(":memory:");
	const wrong: string[] = [];
	let id = 0;
	for (const from of STATES)
		for (const to of STATES)
			for (const attempt of ["earlier", "same", "later"] as const)
				for (const newer of [true, false]) {
					const row = SAME[from];
					const allowed =
						attempt === "later"
							? from !== "unknown"
							: attempt === "same" &&
								(states(row.any).includes(to) ||
									(newer && states(row.late ?? "").includes(to)));
					const next = receiptTransition(from, {
						type: "report",
						to,
						attempt,
						newer,
					});
					const messageId = `m${id++}`;
					store.setReceipt(receipt({ messageId, state: from }));
					const changed = store.setReceipt(
						receipt({
							messageId,
							state: to,
							attempt: { earlier: 1, same: 2, later: 3 }[attempt],
							updatedAt: newer ? 1000 : 999,
						}),
					);
					const stored = store.receipt(messageId, "a")?.state;
					if (
						next !== (allowed ? to : null) ||
						changed !== allowed ||
						stored !== (allowed ? to : from)
					)
						wrong.push(
							`${from} -> ${to} (${attempt}, ${newer ? "newer" : "older"})`,
						);
				}
	expect(wrong).toEqual([]);
	store.close();
});

test("each receipt state takes only the other events in the table", () => {
	for (const { type, from, to } of OTHER)
		for (const state of STATES)
			expect([type, state, receiptTransition(state, { type })]).toEqual([
				type,
				state,
				states(from).includes(state) ? to : null,
			]);
});

test("a closed request takes no reply", () => {
	for (const state of STATES)
		expect([
			state,
			receiptTransition(state, { type: "reply" }) === null,
		]).toEqual([state, CLOSED_REQUEST_STATES.has(state)]);
});
