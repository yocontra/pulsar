import { describe, expect, test } from "bun:test";
import {
	runSetupStep,
	type SetupStep,
	type StepContext,
	type StepStatus,
	stepContext,
} from "../src/setup/steps.ts";

function stub(status: StepStatus, result = true) {
	const runs: string[] = [];
	const step: SetupStep = {
		id: "stub",
		summary: "stub",
		describe: "a stub step",
		question: "Run the stub?",
		status: async () => status,
		run: async () => {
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
		log: (line) => lines.push(line),
		lines,
	};
}

describe("runSetupStep", () => {
	test("a step set up on an earlier run keeps or repairs itself without asking", async () => {
		for (const status of ["current", "stale"] as const) {
			const { step, runs } = stub(status);
			// Not --yes and no terminal: asking would answer "no" and skip.
			expect(await runSetupStep(step, ctx(false))).toBe(true);
			expect(runs).toEqual(["run"]);
		}
	});

	test("a step not set up yet asks first; --yes accepts", async () => {
		const { step, runs } = stub(null);
		expect(await runSetupStep(step, ctx(true))).toBe(true);
		expect(runs).toEqual(["run"]);
	});

	test("a status passed in wins over the step's own, and failures report false", async () => {
		const { step, runs } = stub(null, false);
		const c = ctx(false);
		expect(await runSetupStep(step, c, "current")).toBe(false);
		expect(runs).toEqual(["run"]);
		const broken: SetupStep = {
			...step,
			status: async () => "stale",
			run: async () => {
				throw new Error("boom\nmore");
			},
		};
		expect(await runSetupStep(broken, c)).toBe(false);
		expect(c.lines.at(-1)).toContain("boom");
		expect(c.lines.at(-1)).not.toContain("more");
	});
});
