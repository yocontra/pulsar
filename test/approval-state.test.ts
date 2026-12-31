import { expect, test } from "bun:test";
import type { ApprovalState } from "../src/http/wire.ts";
import {
	type ApprovalEvent,
	approvalTransition,
} from "../src/service/approval-state.ts";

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
