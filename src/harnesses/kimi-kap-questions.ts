import type {
	AgentContext,
	ElicitationPropertySchema,
} from "@agentclientprotocol/sdk";
import { obj } from "../util.ts";
import type { KapInteraction } from "./kimi-kap-session.ts";

type QuestionAnswer =
	| { kind: "single"; option_id: string }
	| { kind: "multi"; option_ids: string[] }
	| { kind: "other"; text: string }
	| { kind: "multi_with_other"; option_ids: string[]; other_text: string }
	| { kind: "skipped" };

const dismissed = { dismissed: true } as const;
const ID = /^[\w.-]{1,120}$/;

export function kimiText(v: unknown, limit: number) {
	return typeof v === "string"
		? v
				.replace(/[\p{Cc}\p{Cf}]/gu, " ")
				.trim()
				.slice(0, limit)
		: "";
}

export async function kimiKapQuestion(
	request: KapInteraction["request"],
	sessionId: string,
	client: Pick<AgentContext, "request">,
	signal: AbortSignal,
): Promise<{ answers: Record<string, QuestionAnswer> } | typeof dismissed> {
	if (
		signal.aborted ||
		!Array.isArray(request.questions) ||
		!request.questions.length ||
		request.questions.length > 4
	)
		return dismissed;
	const properties: Record<string, ElicitationPropertySchema> = {};
	const questions = new Map<
		string,
		{ choice: string; other?: string; multiple: boolean; options: Set<string> }
	>();
	for (const [i, value] of request.questions.entries()) {
		const q = obj(value);
		const id = q?.id;
		const question = kimiText(q?.question, 700);
		if (
			!q ||
			typeof id !== "string" ||
			!ID.test(id) ||
			questions.has(id) ||
			!question ||
			!Array.isArray(q.options) ||
			q.options.length < 2 ||
			q.options.length > 4
		)
			return dismissed;
		const choice = `choice_${i}`;
		const multiple = q.multi_select === true;
		const options = new Set<string>();
		const labels = new Set<string>();
		const choices: { const: string; title: string }[] = [];
		for (const raw of q.options) {
			const o = obj(raw);
			const label = kimiText(o?.label, 120);
			if (
				typeof o?.id !== "string" ||
				!ID.test(o.id) ||
				options.has(o.id) ||
				!label ||
				labels.has(label)
			)
				return dismissed;
			options.add(o.id);
			labels.add(label);
			const detail = kimiText(o.description, 70);
			choices.push({
				const: o.id,
				title: detail ? `${label} — ${detail}` : label,
			});
		}
		const body = kimiText(q.body, 250);
		const description = [
			question,
			body,
			q.allow_other === true && !multiple
				? "Choose one option or enter your own answer below."
				: "",
		]
			.filter(Boolean)
			.join("\n");
		properties[choice] = multiple
			? {
					type: "array",
					description,
					items: { anyOf: choices },
					minItems: 1,
					maxItems: choices.length,
				}
			: { type: "string", description, oneOf: choices };
		const other = q.allow_other === true ? `other_${i}` : undefined;
		if (other) {
			const heading = kimiText(q.other_label, 100) || "Other";
			const detail = kimiText(q.other_description, 130);
			properties[other] = {
				type: "string",
				description: `${heading} for ${question}${detail ? ` — ${detail}` : ""}`,
				minLength: 1,
				maxLength: 4000,
			};
		}
		questions.set(id, { choice, other, multiple, options });
	}
	try {
		const result = await client.request(
			"elicitation/create",
			{
				sessionId,
				mode: "form",
				message: "Kimi needs your answer",
				requestedSchema: { type: "object", properties },
			},
			{ cancellationSignal: signal, stopWaitingOnCancel: true },
		);
		if (signal.aborted || result.action !== "accept") return dismissed;
		const content = obj(result.content);
		if (!content) return dismissed;
		const answers = new Map<string, QuestionAnswer>();
		for (const [id, q] of questions) {
			const value = content[q.choice];
			const ids =
				value === undefined
					? []
					: q.multiple && Array.isArray(value)
						? value
						: !q.multiple && typeof value === "string"
							? [value]
							: null;
			const other = q.other ? content[q.other] : undefined;
			if (
				!ids ||
				ids.some((item) => typeof item !== "string" || !q.options.has(item)) ||
				new Set(ids).size !== ids.length ||
				(other !== undefined &&
					(typeof other !== "string" ||
						!other.trim() ||
						other.length > 4000)) ||
				(!q.multiple && ids.length && other !== undefined)
			)
				return dismissed;
			const idsAsStrings = ids as string[];
			if (typeof other === "string") {
				answers.set(
					id,
					idsAsStrings.length
						? {
								kind: "multi_with_other",
								option_ids: idsAsStrings,
								other_text: other,
							}
						: { kind: "other", text: other },
				);
			} else if (idsAsStrings.length) {
				answers.set(
					id,
					q.multiple
						? { kind: "multi", option_ids: idsAsStrings }
						: { kind: "single", option_id: idsAsStrings[0]! },
				);
			} else answers.set(id, { kind: "skipped" });
		}
		return { answers: Object.fromEntries(answers) };
	} catch {
		return dismissed;
	}
}
