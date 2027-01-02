import { expect, test } from "bun:test";
import { handoffInstructions } from "../../src/handoff-text.ts";
import {
	handoffBody,
	handoffMessage,
	handoffParts,
	noteOf,
} from "../src/features/handoff/message.ts";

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

test("the note and the technical part make the same text as before", () => {
	const extra = { outstanding: "Which branch?", quote: "+return proof;\n" };
	const { technical, note } = handoffParts(source, extra);
	// The app wrote this line, not the user: it is not part of the note.
	expect(technical).toBe(
		`${handoffMessage(source)}\n\nIt is waiting for an answer: Which branch?`,
	);
	expect(note).toBe("Selected historical diff quote:\n\n+return proof;\n");
	expect(handoffBody(technical, note)).toBe(handoffMessage(source, extra));
	// An empty note sends the instructions alone, so Send needs no typing.
	expect(handoffParts(source).note).toBe("");
	expect(handoffBody(technical, "  \n")).toBe(technical);
	expect(handoffBody(technical, "Use the test db.")).toBe(
		`${technical}\n\nUse the test db.`,
	);
	expect(noteOf(`${technical}\n\nUse the test db.`, technical)).toBe(
		"Use the test db.",
	);
	expect(noteOf(technical, technical)).toBe("");
	expect(noteOf("An older text", technical)).toBe("An older text");
});
