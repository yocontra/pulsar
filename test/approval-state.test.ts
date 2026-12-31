import { expect, test } from "bun:test";
import type { ApprovalState } from "../src/http/wire.ts";
import {
	type ApprovalEvent,
	approvalTransition,
} from "../src/service/approval-state.ts";
import { createServiceRig } from "./http-harness.ts";

const FINAL: ApprovalState[] = [
	"allowed",
	"denied",
	"expired",
	"answered-locally",
	"provider-unconfirmed",
];

// The result from `pending`, then the result from `awaiting-provider`.
const TABLE: [ApprovalEvent, ApprovalState | null, ApprovalState | null][] = [
	[{ type: "answer", allowed: true, viaProvider: false }, "allowed", null],
	[{ type: "answer", allowed: false, viaProvider: false }, "denied", null],
	[
		{ type: "answer", allowed: true, viaProvider: true },
		"awaiting-provider",
		null,
	],
	[
		{ type: "answer", allowed: false, viaProvider: true },
		"awaiting-provider",
		null,
	],
	[{ type: "answered-locally" }, "answered-locally", null],
	[{ type: "expire" }, "expired", null],
	[{ type: "provider-confirmed", allowed: true }, null, "allowed"],
	[{ type: "provider-confirmed", allowed: false }, null, "denied"],
	[{ type: "provider-unconfirmed" }, null, "provider-unconfirmed"],
];

for (const [event, pending, awaiting] of TABLE)
	test(`approval + ${JSON.stringify(event)}`, () => {
		expect(approvalTransition("pending", event)).toBe(pending);
		expect(approvalTransition("awaiting-provider", event)).toBe(awaiting);
		// A final state accepts nothing.
		for (const state of FINAL)
			expect(approvalTransition(state, event)).toBeNull();
	});

test("the stored approval changes only as the table says", () => {
	const rig = createServiceRig();
	try {
		const { approvals } = rig.service;
		const writers: [ApprovalEvent, (id: string) => unknown][] = [
			[{ type: "expire" }, (id) => approvals.cancelPresence(id)],
			[
				{ type: "answer", allowed: true, viaProvider: false },
				(id) => approvals.endPresence(id, true, "Touch ID"),
			],
			[
				{ type: "answer", allowed: false, viaProvider: false },
				(id) => approvals.endPresence(id, false, "Touch ID"),
			],
		];
		const seed = (id: string, state: ApprovalState) =>
			rig.store.run(
				`INSERT INTO approvals (id, agent_id, tool, input, input_hash, state, created_at, expires_at, source)
				 VALUES (?, 'a', 'Pulsar', '{}', 'h', ?, 1, 2, 'presence')`,
				id,
				state,
			);
		const stored = (id: string) =>
			rig.store.one("SELECT state FROM approvals WHERE id = ?", id)?.state;
		const states: ApprovalState[] = ["pending", "awaiting-provider", ...FINAL];

		for (const [n, [event, write]] of writers.entries())
			for (const from of states) {
				const id = `${n}-${from}`;
				seed(id, from);
				write(id);
				expect(stored(id)).toBe(approvalTransition(from, event) ?? from);
			}

		rig.store.run("DELETE FROM approvals");
		for (const from of states) seed(from, from);
		approvals.expireStale();
		expect(states.map(stored)).toEqual([
			"expired",
			"provider-unconfirmed",
			...FINAL,
		]);
	} finally {
		rig.close();
	}
});
