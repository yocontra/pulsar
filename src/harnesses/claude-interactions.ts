import type {
	InteractionAnswer,
	InteractionPrompt,
	PlanChoice,
} from "../http/wire.ts";
import { cleanPrompt } from "../service/interactions.ts";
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

export function classifyClaude(
	tool: string,
	input: Record<string, unknown>,
): InteractionPrompt | null {
	if (tool === "AskUserQuestion") {
		const qs = Array.isArray(input.questions) ? input.questions : [];
		return cleanPrompt({
			kind: "question",
			questions: qs.map((q) => {
				const x = (q ?? {}) as Record<string, unknown>;
				return { ...x, id: x.question, allowOther: true };
			}),
		});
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
		for (const q of prompt.questions)
			answers[q.id] = (answer.answers[q.id] ?? []).join(", ");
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
