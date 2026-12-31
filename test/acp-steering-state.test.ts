import { expect, test } from "bun:test";
import {
	keepsMessage,
	type SteerOutcome,
} from "../src/harnesses/acp-steering.ts";

test("only a requeued or pending message stays with the session", () => {
	const table: Record<SteerOutcome, boolean> = {
		requeued: true,
		pending: true,
		injected: false,
		uncertain: false,
		failed: false,
		withdrawn: false,
	};
	for (const [outcome, keeps] of Object.entries(table))
		expect([outcome, keepsMessage(outcome as SteerOutcome)]).toEqual([
			outcome,
			keeps,
		]);
});
