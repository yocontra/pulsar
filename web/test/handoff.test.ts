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

test("handoffMessage matches backend instructions and appends redacted question and diff quote", () => {
	const base = handoffMessage(source);
	expect(base).toBe(
		handoffInstructions({
			id: "m1/codex:source",
			name: "Release check",
			harness: "codex",
			machine: "studio",
			cwd: "/work/demo",
			state: "idle",
		}),
	);
	expect(base).toMatch(/inspect_agent[\s\S]*m1\/codex:source/);
	expect(base).not.toMatch(/https?:/);
	expect(base.length).toBeLessThanOrEqual(1024);

	const extra = handoffMessage(source, {
		outstanding: "Use token ghp_abcdefghijklmnopqrstuvwxyz0123456789?",
		quote: "+return proof;",
	});
	expect(extra.startsWith(base)).toBe(true);
	expect(extra).toContain("It is waiting for an answer: Use token");
	expect(extra).not.toContain("ghp_abcdefghijklmnopqrstuvwxyz0123456789");
	expect(extra).toContain("Selected historical diff quote:\n\n+return proof;");
});
