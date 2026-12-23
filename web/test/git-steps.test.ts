import { describe, expect, test } from "bun:test";
import type { Step } from "../src/features/git/model.ts";
import {
	type Failure,
	type Phase,
	runSteps,
	type StepDeps,
} from "../src/features/git/steps.ts";

class Refused extends Error {
	override name = "NotAllowedError";
}
class Coded extends Error {
	constructor(readonly code: string) {
		super(code);
	}
}
const RESULT: Record<Step, unknown> = {
	commit: { sha: "abc1234", branch: "feat", subject: "m", files: 1 },
	push: {
		branch: "feat",
		remote: "origin",
		upstream: "origin/feat",
		pushed: true,
	},
	pr: {
		pr: { number: 9, url: "https://github.com/a/b/pull/9" },
		created: true,
	},
};
const COMMIT = { files: ["a.ts"], message: "m" };

function harness(
	over: Partial<StepDeps> = {},
	fail: Record<number, Error> = {},
	taps: boolean[] = [],
) {
	const calls: { step: Step; params: object }[] = [];
	const phases: Phase[] = [];
	const asked: string[] = [];
	const failures: Failure[] = [];
	const failedSteps: Step[] = [];
	const deps: StepDeps = {
		remote: false,
		working: false,
		status: { onDefault: false, branch: "feat", defaultBranch: "main" },
		act: async (step, params) => {
			calls.push({ step, params });
			const e = fail[calls.length];
			if (e) throw e;
			return RESULT[step];
		},
		classify: (e) =>
			e instanceof Refused
				? "not_allowed"
				: e instanceof Coded
					? (e.code as Failure)
					: "other",
		askBusy: async (w) => {
			asked.push(`busy:${w}`);
			return true;
		},
		askDefault: async (b) => {
			asked.push(`default:${b}`);
			return true;
		},
		waitTap: async (p) => {
			phases.push(p);
			return taps.shift() ?? true;
		},
		needsTap: false,
		progress: (p) => phases.push(p),
		refresh: () => {},
		live: () => true,
		failed: (_e, f, step) => {
			failures.push(f);
			failedSteps.push(step);
		},
		now: () => 0,
		...over,
	};
	return { deps, calls, phases, asked, failures, failedSteps };
}

describe("runSteps", () => {
	test("local flow, working/default confirmations, and dropping PR on default branch", async () => {
		const h = harness();
		expect(await runSteps(["commit", "push", "pr"], COMMIT, h.deps)).toEqual({
			kind: "done",
			text: "Created PR #9",
			href: "https://github.com/a/b/pull/9",
		});
		expect(h.calls).toEqual([
			{ step: "commit", params: COMMIT },
			{ step: "push", params: {} },
			{ step: "pr", params: {} },
		]);
		expect(h.phases.filter((p) => p.kind === "paused")).toEqual([]);

		const busy = harness({ working: true });
		await runSteps(["commit", "push"], COMMIT, busy.deps);
		expect(busy.asked).toEqual(["busy:Commit"]);
		expect(busy.calls.map((c) => c.params)).toEqual([
			{ ...COMMIT, confirmBusy: true },
			{ confirmBusy: true },
		]);
		const declined = harness({ working: true, askBusy: async () => false });
		expect(await runSteps(["push"], undefined, declined.deps)).toEqual({
			kind: "idle",
		});

		const defPush = harness({
			status: { onDefault: true, branch: "main", defaultBranch: "main" },
		});
		await runSteps(["push"], undefined, defPush.deps);
		expect(defPush.asked).toEqual(["default:main"]);
		expect(defPush.calls[0]!.params).toEqual({ confirmDefault: true });

		const defCommit = harness();
		defCommit.deps.act = async (step, params) => {
			defCommit.calls.push({ step, params });
			return step === "commit"
				? { ...(RESULT.commit as object), branch: "main" }
				: RESULT[step];
		};
		expect(
			await runSteps(
				["commit", "push", "pr"],
				{ ...COMMIT, confirmDefault: true },
				defCommit.deps,
			),
		).toMatchObject({ text: "Pushed to origin/feat" });
		expect(defCommit.calls.map((c) => c.step)).toEqual(["commit", "push"]);
	});

	test("remote tap flow, pause/retry on NotAllowed, confirm races, and failure handling", async () => {
		const tap = harness({ remote: true, needsTap: true });
		expect(
			await runSteps(["commit", "push", "pr"], COMMIT, tap.deps),
		).toMatchObject({ text: "Created PR #9" });
		expect(
			tap.phases
				.filter((p) => p.kind === "paused")
				.map((p) => (p as { step: Step }).step),
		).toEqual(["push", "pr"]);

		const stopped = harness({ remote: true, needsTap: true }, {}, [false]);
		expect(
			await runSteps(["commit", "push", "pr"], COMMIT, stopped.deps),
		).toEqual({ kind: "done", text: "Committed abc1234" });

		const retry = harness({ remote: true }, { 2: new Refused("no gesture") });
		expect(
			await runSteps(["commit", "push", "pr"], COMMIT, retry.deps),
		).toMatchObject({ text: "Created PR #9" });
		expect(retry.calls.map((c) => c.step)).toEqual([
			"commit",
			"push",
			"push",
			"pr",
		]);

		const firstFail = harness({ remote: true }, { 1: new Refused("cancel") });
		expect(await runSteps(["push", "pr"], undefined, firstFail.deps)).toEqual({
			kind: "idle",
		});
		expect(firstFail.failures).toEqual(["not_allowed"]);

		const rBusy = harness({}, { 1: new Coded("confirm_busy") });
		await runSteps(["commit"], COMMIT, rBusy.deps);
		expect(rBusy.calls.map((c) => c.params)).toEqual([
			COMMIT,
			{ ...COMMIT, confirmBusy: true },
		]);

		const rDef = harness({}, { 1: new Coded("confirm_default") });
		await runSteps(["push"], undefined, rDef.deps);
		expect(rDef.calls.map((c) => c.params)).toEqual([
			{},
			{ confirmDefault: true },
		]);

		const err = harness({}, { 2: new Error("Push rejected") });
		expect(await runSteps(["commit", "push", "pr"], COMMIT, err.deps)).toEqual({
			kind: "idle",
		});
		expect(err.failures).toEqual(["other"]);
		expect(err.failedSteps).toEqual(["push"]);

		const cancel = harness({}, { 1: new Coded("cancelled") });
		expect(await runSteps(["push"], undefined, cancel.deps)).toEqual({
			kind: "idle",
		});
		expect(cancel.failures).toEqual([]);
	});
});
