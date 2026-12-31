import { expect, test } from "bun:test";
import {
	classifyClaude,
	decideClaude,
} from "../src/harnesses/claude-interactions.ts";

test("a Claude answer uses the full question text, also for a long question", () => {
	const long = `Which one? ${"context ".repeat(200)}`;
	const input = {
		questions: [
			{ question: "" },
			{ question: long, options: [{ label: "A" }, { label: "B" }] },
			{ question: "Short?", options: [{ label: "C" }, { label: "D" }] },
		],
	};
	const prompt = classifyClaude("AskUserQuestion", input);
	if (prompt?.kind !== "question") throw new Error("expected questions");
	const answers = Object.fromEntries(
		prompt.questions.map((q) => [q.id, [q.options[0]?.label ?? ""]]),
	);
	const decision = decideClaude(prompt, input, { kind: "question", answers });
	expect(decision).toMatchObject({
		behavior: "allow",
		updatedInput: { answers: { [long]: "A", "Short?": "C" } },
	});
});
