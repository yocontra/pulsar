import type {
	InteractionAnswer,
	InteractionPrompt,
	PlanChoice,
} from "../http/wire.ts";
import { cleanPrompt } from "./interactions.ts";
import type { HookDecision } from "./types.ts";

const PLAN_CHOICES: PlanChoice[] = [
	{ id: "approve", label: "Approve plan", approves: true },
	{
		id: "keep-planning",
		label: "Keep planning",
		approves: false,
		feedback: true,
	},
];

const questionsOf = (input: Record<string, unknown>) =>
	Array.isArray(input.questions) ? input.questions : [];

const questionPrompt = (questions: unknown[]) =>
	cleanPrompt({
		kind: "question",
		questions: questions.map((q) => {
			const x = (q ?? {}) as Record<string, unknown>;
			return { ...x, id: x.question, allowOther: true };
		}),
	});

/** Claude finds an answer by the full question. A prompt ID can be a shorter copy. */
function fullQuestions(input: Record<string, unknown>) {
	const full = new Map<string, string>();
	for (const q of questionsOf(input)) {
		const one = questionPrompt([q]);
		const id = one?.kind === "question" && one.questions[0]?.id;
		if (id && typeof q?.question === "string") full.set(id, q.question);
	}
	return full;
}

export function classifyClaude(
	tool: string,
	input: Record<string, unknown>,
): InteractionPrompt | null {
	if (tool === "AskUserQuestion") {
		return questionPrompt(questionsOf(input));
	}
	if (tool === "EnterPlanMode")
		return cleanPrompt({
			kind: "confirm",
			title: "Enter plan mode?",
			message: "Claude wants to plan first, without changing files.",
		});
	if (tool === "ExitPlanMode")
		return cleanPrompt({
			kind: "plan",
			plan: typeof input.plan === "string" ? input.plan : "",
			planFile: input.planFilePath,
			choices: PLAN_CHOICES,
		});
	return null;
}

const DECLINED = "The user declined to answer from the Pulsar app.";

export function decideClaude(
	prompt: InteractionPrompt,
	input: Record<string, unknown>,
	answer: InteractionAnswer,
): HookDecision {
	if (prompt.kind === "question" && answer.kind === "question") {
		const answers: Record<string, string> = {};
		const full = fullQuestions(input);
		for (const q of prompt.questions)
			answers[full.get(q.id) ?? q.id] = (answer.answers[q.id] ?? []).join(", ");
		return { behavior: "allow", updatedInput: { ...input, answers } };
	}
	if (
		prompt.kind === "confirm" &&
		answer.kind === "confirm" &&
		answer.confirmed
	)
		return { behavior: "allow", updatedInput: input };
	if (prompt.kind === "plan" && answer.kind === "plan") {
		const choice = prompt.choices.find((c) => c.id === answer.choice);
		if (choice?.approves) return { behavior: "allow", updatedInput: input };
		return {
			behavior: "deny",
			message: answer.feedback
				? `Keep planning. Feedback from the Pulsar app: ${answer.feedback}`
				: "Keep planning: the user did not approve the plan in the Pulsar app.",
		};
	}
	return { behavior: "deny", message: DECLINED };
}
