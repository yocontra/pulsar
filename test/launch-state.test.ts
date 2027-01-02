import { expect, test } from "bun:test";
import type { LaunchStep } from "../src/http/wire.ts";
import {
	endAfterRestart,
	followTransition,
	isFinalStep,
} from "../src/service/launch-state.ts";

const OPEN: LaunchStep[] = [
	"worktree",
	"starting",
	"waiting",
	"terminal",
	"sending",
];
const FINAL: LaunchStep[] = ["done", "failed"];

test("only done and failed are final", () => {
	expect(OPEN.map(isFinalStep)).toEqual([false, false, false, false, false]);
	expect(FINAL.map(isFinalStep)).toEqual([true, true]);
});

test("an open remote launch takes a new report and refuses an old one", () => {
	for (const from of OPEN)
		for (const to of [...OPEN, ...FINAL])
			for (const reconnecting of [false, true]) {
				const held = { step: from, updatedAt: 10, reconnecting };
				for (const updatedAt of [10, 11])
					expect(
						followTransition(held, { type: "report", step: to, updatedAt }),
					).toEqual({ step: to, updatedAt, reconnecting: false });
				for (const updatedAt of [9, NaN, Infinity]) {
					expect(
						followTransition(held, { type: "report", step: to, updatedAt }),
					).toBeNull();
				}
			}
});

test("an open remote launch that does not answer is reconnecting", () => {
	for (const step of OPEN)
		for (const reconnecting of [false, true])
			expect(
				followTransition(
					{ step, updatedAt: 10, reconnecting },
					{ type: "lost" },
				),
			).toEqual({ step, updatedAt: 10, reconnecting: true });
});

test("a finished remote launch accepts nothing", () => {
	for (const step of FINAL) {
		const held = { step, updatedAt: 10, reconnecting: false };
		expect(followTransition(held, { type: "lost" })).toBeNull();
		for (const to of [...OPEN, ...FINAL])
			for (const updatedAt of [9, 10, 11])
				expect(
					followTransition(held, { type: "report", step: to, updatedAt }),
				).toBeNull();
	}
});

test("a restart ends a launch by what is known about the agent and the message", () => {
	const end = (
		step: LaunchStep,
		prompt: boolean,
		sent: boolean,
		agentId: string | null,
	) => endAfterRestart({ step, prompt, sent, agentId });
	for (const step of OPEN) {
		expect(end(step, true, true, "a")).toBe("done");
		expect(end(step, true, true, null)).toBe("agent-unknown");
		expect(end(step, false, false, "a")).toBe("agent-unknown");
		expect(end(step, true, false, "a")).toBe(
			step === "sending" ? "message-unknown" : "agent-unknown",
		);
	}
});
