import { describe, expect, test } from "bun:test";
import {
	runSetupStep,
	type SetupStep,
	type StepContext,
	type StepStatus,
	stepContext,
} from "../src/setup/steps.ts";

function stub(status: StepStatus, result = true, fail = false) {
	const runs: string[] = [];
	const step: SetupStep = {
		id: "stub",
		summary: "stub",
		describe: "a stub step",
		question: "Run?",
		status: async () => status,
		run: async () => {
			if (fail) throw new Error("boom\nmore");
			runs.push("run");
			return result;
		},
	};
	return { step, runs };
}

function ctx(yes: boolean): StepContext & { lines: string[] } {
	const lines: string[] = [];
	return {
		...stepContext(
			yes,
			() => {},
			() => {},
			{ node: "node", cli: "cli" },
		),
		log: (l) => lines.push(l),
		lines,
	};
}

describe("runSetupStep", () => {
	test("runs current/stale without asking, accepts --yes, respects override, catches failure", async () => {
		for (const status of ["current", "stale"] as const) {
			const { step, runs } = stub(status);
			expect(await runSetupStep(step, ctx(false))).toBe(true);
			expect(runs).toEqual(["run"]);
		}
		const y = stub(null);
		expect(await runSetupStep(y.step, ctx(true))).toBe(true);
		expect(y.runs).toEqual(["run"]);

		const ov = stub(null, false);
		const c = ctx(false);
		expect(await runSetupStep(ov.step, c, "current")).toBe(false);
		expect(ov.runs).toEqual(["run"]);

		const br = stub("stale", false, true);
		expect(await runSetupStep(br.step, c)).toBe(false);
		expect(c.lines.at(-1)).toContain("boom");
		expect(c.lines.at(-1)).not.toContain("more");
	});
});
