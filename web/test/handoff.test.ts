import { expect, test } from "bun:test";
import { handoffInstructions } from "../../src/service/inspect.ts";
import { handoffMessage } from "../src/features/handoff/message.ts";

const source = {
	id: "codex:source",
	address: "m1/codex:source",
	name: "Release check",
	harness: "codex",
	machine: "studio",
	cwd: "/work/demo",
	machineId: "m1",
	state: "idle" as const,
	needsYou: null,
};

test("the app sends the same instructions as pulsar handoff and inspect_agent view=instructions", () => {
	const text = handoffMessage(source);
	expect(text).toBe(
		handoffInstructions({
			id: "m1/codex:source",
			name: "Release check",
			harness: "codex",
			machine: "studio",
			cwd: "/work/demo",
			state: "idle",
		}),
	);
	expect(text).toContain("inspect_agent");
	expect(text).toContain("m1/codex:source");
	expect(text).not.toMatch(/https?:/);
	expect(text.length).toBeLessThanOrEqual(1024);
});

test("an open question and a selected diff quote go after the instructions, redacted", () => {
	const text = handoffMessage(source, {
		outstanding: "Use token ghp_abcdefghijklmnopqrstuvwxyz0123456789?",
		quote: "+return proof;",
	});
	expect(text.startsWith(handoffMessage(source))).toBe(true);
	expect(text).toContain("It is waiting for an answer: Use token");
	expect(text).not.toContain("ghp_abcdefghijklmnopqrstuvwxyz0123456789");
	expect(text).toContain("Selected historical diff quote:\n\n+return proof;");
});
