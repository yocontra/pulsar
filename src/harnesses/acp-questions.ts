import type {
	CreateElicitationRequest,
	ElicitationContentValue,
	ElicitationPropertySchema,
	RequestPermissionRequest,
} from "@agentclientprotocol/sdk";
import type { InteractionPrompt, InteractionQuestion } from "../http/wire.ts";

type Choice = { label: string; value: string; description?: string };
const MAX_QUESTIONS = 20;
const MAX_CHOICES = 50;

function choices(entries: Choice[]): Map<string, string> | null {
	if (!entries.length || entries.length > MAX_CHOICES) return null;
	const mapped = new Map<string, string>();
	for (const { label, value } of entries) {
		if (typeof label !== "string" || typeof value !== "string") return null;
		const text = label.trim().slice(0, 200);
		if (!text || mapped.has(text) || value.length > 4096) return null;
		mapped.set(text, value);
	}
	return mapped;
}

function disambiguatedChoices(entries: Choice[]): {
	map: Map<string, string>;
	options: Array<{ label: string; description?: string }>;
} | null {
	if (!entries.length || entries.length > MAX_CHOICES) return null;
	const baseLabels: string[] = [];
	for (const { label, value } of entries) {
		if (typeof label !== "string" || typeof value !== "string") return null;
		const text = label.trim().slice(0, 200);
		if (!text || value.length > 4096) return null;
		baseLabels.push(text);
	}
	const counts = new Map<string, number>();
	for (const base of baseLabels) counts.set(base, (counts.get(base) ?? 0) + 1);
	const used = new Set<string>();
	for (const base of baseLabels) if (counts.get(base) === 1) used.add(base);
	const map = new Map<string, string>();
	const options: Array<{ label: string; description?: string }> = [];
	for (let i = 0; i < entries.length; i++) {
		const base = baseLabels[i]!;
		let label = base;
		if ((counts.get(base) ?? 0) > 1) {
			let suffix = i + 1;
			label = `${base.slice(0, 200 - ` (${suffix})`.length)} (${suffix})`;
			while (used.has(label)) {
				suffix++;
				label = `${base.slice(0, 200 - ` (${suffix})`.length)} (${suffix})`;
			}
		}
		used.add(label);
		map.set(label, entries[i]!.value);
		const desc = entries[i]!.description?.trim();
		options.push(
			desc && desc !== label ? { label, description: desc } : { label },
		);
	}
	return { map, options };
}

const question = (
	id: string,
	title: string,
	options:
		| Map<string, string>
		| Array<{ label: string; description?: string }>
		| null,
	multiSelect = false,
	allowOther = options === null,
	header?: string,
): InteractionQuestion => ({
	id,
	question: title.trim().slice(0, 1000) || id,
	...(header ? { header } : {}),
	options:
		options === null
			? []
			: Array.isArray(options)
				? options
				: [...options.keys()].map((label) => ({ label })),
	multiSelect,
	allowOther,
});

export function antigravityQuestion(request: RequestPermissionRequest) {
	const ids = request.options.map(({ optionId }) => optionId);
	if (ids.some((id) => !id.trim()) || new Set(ids).size !== ids.length)
		return null;
	const built = disambiguatedChoices(
		request.options.map(({ name, optionId }) => ({
			label: name.trim() || optionId,
			value: optionId,
		})),
	);
	if (!built) return null;
	return {
		prompt: {
			kind: "question",
			questions: [
				question(
					"choice",
					request.toolCall.title ?? "Choose an option",
					built.options,
					false,
					false,
				),
			],
		} satisfies InteractionPrompt,
		answer: (answers: Record<string, string[]>) =>
			answers.choice?.length === 1
				? built.map.get(answers.choice[0]!)
				: undefined,
	};
}

type Field = {
	prompt: InteractionQuestion;
	convert: (values: string[]) => ElicitationContentValue | undefined;
};

const toChoices = (oneOf: unknown, enums: unknown) =>
	Array.isArray(oneOf)
		? choices(
				(oneOf as { title: string; const: string }[]).map((o) => ({
					label: o.title,
					value: o.const,
				})),
			)
		: Array.isArray(enums)
			? choices((enums as string[]).map((v) => ({ label: v, value: v })))
			: null;

function formField(
	id: string,
	schema: ElicitationPropertySchema,
): Field | null {
	const title =
		(typeof schema.description === "string" && schema.description.trim()) ||
		(typeof schema.title === "string" && schema.title.trim()) ||
		id;
	if (schema.type === "string") {
		const options = toChoices(schema.oneOf, schema.enum);
		if ((schema.oneOf != null || schema.enum != null) && !options) return null;
		if (!options && (schema.pattern != null || schema.format != null))
			return null;
		return {
			prompt: question(id, title, options),
			convert(values) {
				if (values.length !== 1) return;
				const v = options ? options.get(values[0]!) : values[0];
				if (
					v === undefined ||
					v.length > 4000 ||
					(typeof schema.minLength === "number" &&
						v.length < schema.minLength) ||
					(typeof schema.maxLength === "number" && v.length > schema.maxLength)
				)
					return;
				return v;
			},
		};
	}
	if (
		schema.type === "array" &&
		typeof schema.items === "object" &&
		schema.items !== null
	) {
		const items = schema.items as { anyOf?: unknown; enum?: unknown };
		const options = toChoices(items.anyOf, items.enum);
		if (!options) return null;
		return {
			prompt: question(id, title, options, true),
			convert(values) {
				if (
					new Set(values).size !== values.length ||
					(typeof schema.minItems === "number" &&
						values.length < schema.minItems) ||
					(typeof schema.maxItems === "number" &&
						values.length > schema.maxItems)
				)
					return;
				const selected = values.map((v) => options.get(v));
				if (selected.every((v) => v !== undefined)) return selected;
			},
		};
	}
	if (schema.type === "boolean") {
		const options = new Map([
			["Yes", "true"],
			["No", "false"],
		]);
		return {
			prompt: question(id, title, options),
			convert: (values) =>
				values.length === 1 && options.has(values[0]!)
					? values[0] === "Yes"
					: undefined,
		};
	}
	if (schema.type === "number" || schema.type === "integer") {
		return {
			prompt: question(id, title, null),
			convert(values) {
				if (values.length !== 1) return;
				const plain = values[0]!.trim();
				if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(plain))
					return;
				const v = Number(plain);
				if (
					!Number.isFinite(v) ||
					(schema.type === "integer" && !Number.isSafeInteger(v)) ||
					(typeof schema.minimum === "number" && v < schema.minimum) ||
					(typeof schema.maximum === "number" && v > schema.maximum)
				)
					return;
				return v;
			},
		};
	}
	return null;
}

function skipOption(field: Field): string {
	const labels = new Set(field.prompt.options.map(({ label }) => label));
	let label = "Skip this field";
	while (labels.has(label)) label += ".";
	field.prompt.options.push({ label });
	return label;
}

export function elicitationConfirm(params: {
	mode?: unknown;
	message?: unknown;
	url?: unknown;
	requestedSchema?: unknown;
}) {
	if (typeof params.message !== "string") return null;
	if (
		params.mode === "url" &&
		typeof params.url === "string" &&
		URL.canParse(params.url)
	) {
		const url = new URL(params.url);
		if (url.protocol === "https:" && !url.username && !url.password)
			return params.message || "Continue with this provider?";
	}
	const schema = params.requestedSchema;
	if (
		params.mode === "form" &&
		schema &&
		typeof schema === "object" &&
		"type" in schema &&
		"properties" in schema &&
		schema.type === "object" &&
		schema.properties &&
		typeof schema.properties === "object" &&
		!Array.isArray(schema.properties) &&
		!Object.keys(schema.properties).length &&
		(!("required" in schema) ||
			!schema.required ||
			(Array.isArray(schema.required) && !schema.required.length))
	)
		return params.message;
	return null;
}

const ASK_QUESTION_ID = /^q(\d+)$/;

function isOtherField(prop: unknown): boolean {
	if (!prop || typeof prop !== "object" || Array.isArray(prop)) return false;
	const r = prop as { type?: unknown; title?: unknown };
	return r.type === "string" && r.title === "Other";
}

function askQuestionChoices(
	prop: Record<string, unknown>,
): Array<{ const: string; title?: string; description?: string }> | null {
	if (prop.minItems !== undefined || prop.maxItems !== undefined) return null;
	const raw =
		prop.type === "string"
			? prop.oneOf
			: prop.type === "array" &&
					prop.items &&
					typeof prop.items === "object" &&
					!Array.isArray(prop.items)
				? (prop.items as { anyOf?: unknown }).anyOf
				: undefined;
	if (!Array.isArray(raw) || !raw.length) return null;
	const out: Array<{ const: string; title?: string; description?: string }> =
		[];
	for (const item of raw) {
		if (!item || typeof item !== "object" || Array.isArray(item)) return null;
		const e = item as {
			const?: unknown;
			title?: unknown;
			description?: unknown;
		};
		if (
			typeof e.const !== "string" ||
			(e.title !== undefined && typeof e.title !== "string") ||
			(e.description !== undefined && typeof e.description !== "string")
		)
			return null;
		out.push({
			const: e.const,
			...(e.title !== undefined ? { title: e.title } : {}),
			...(e.description !== undefined ? { description: e.description } : {}),
		});
	}
	return out;
}

export function antigravityElicitationQuestions(
	request: CreateElicitationRequest,
) {
	if (request.mode !== "form") return null;
	const schema = request.requestedSchema;
	if (!schema || typeof schema !== "object" || !("properties" in schema))
		return null;
	const { properties, required, title } = schema as {
		properties?: Record<string, unknown>;
		required?: string[] | null;
		title?: string | null;
	};
	if (
		!properties ||
		typeof properties !== "object" ||
		Array.isArray(properties)
	)
		return null;
	const keys = Object.keys(properties);
	const questionIds: string[] = [];
	for (const key of keys) {
		if (ASK_QUESTION_ID.test(key)) {
			if (!isOtherField(properties[`${key}_other`])) return null;
			questionIds.push(key);
		} else if (/^q\d+_other$/.test(key)) {
			const base = key.slice(0, -"_other".length);
			if (!Object.hasOwn(properties, base)) return null;
		} else {
			return null;
		}
	}
	if (!questionIds.length || questionIds.length > MAX_QUESTIONS) return null;
	questionIds.sort((a, b) => Number(a.slice(1)) - Number(b.slice(1)));

	const builtQuestions: Array<{
		id: string;
		multiSelect: boolean;
		map: Map<string, string>;
		prompt: InteractionQuestion;
	}> = [];
	for (let index = 0; index < questionIds.length; index++) {
		const id = questionIds[index]!;
		const rawProp = properties[id];
		if (!rawProp || typeof rawProp !== "object" || Array.isArray(rawProp))
			return null;
		const prop = rawProp as Record<string, unknown>;
		const entries = askQuestionChoices(prop);
		if (!entries) return null;
		const built = disambiguatedChoices(
			entries.map((e) => ({
				label: e.title?.trim() || e.const.trim() || JSON.stringify(e.const),
				value: e.const,
				...(e.description ? { description: e.description } : {}),
			})),
		);
		if (!built) return null;
		const desc =
			typeof prop.description === "string" ? prop.description.trim() : "";
		const fieldTitle = typeof prop.title === "string" ? prop.title.trim() : "";
		const text = desc || fieldTitle || id;
		const header = !desc && fieldTitle ? `Question ${index + 1}` : undefined;
		const multiSelect = prop.type === "array";
		builtQuestions.push({
			id,
			multiSelect,
			map: built.map,
			prompt: question(id, text, built.options, multiSelect, true, header),
		});
	}

	const mandatory = new Set(Array.isArray(required) ? required : []);
	const promptTitle = (title?.trim() || request.message.trim()).slice(0, 300);
	return {
		prompt: {
			kind: "question",
			...(promptTitle ? { title: promptTitle } : {}),
			questions: builtQuestions.map((q) => q.prompt),
		} satisfies InteractionPrompt,
		answer(answers: Record<string, string[]>) {
			const content: Record<string, ElicitationContentValue> = {};
			for (const q of builtQuestions) {
				const values = Object.hasOwn(answers, q.id) ? answers[q.id]! : [];
				const otherId = `${q.id}_other`;
				if (!q.multiSelect) {
					if (values.length > 1) return;
					if (values.length === 1) {
						const raw = values[0]!;
						const mapped = q.map.get(raw);
						if (mapped !== undefined) content[q.id] = mapped;
						else if (raw.length > 0) content[otherId] = raw;
					}
					if (
						mandatory.has(q.id) &&
						!Object.hasOwn(content, q.id) &&
						!Object.hasOwn(content, otherId)
					)
						return;
				} else {
					const selected: string[] = [];
					const extra: string[] = [];
					for (const item of values) {
						const mapped = q.map.get(item);
						if (mapped !== undefined) {
							if (!selected.includes(mapped)) selected.push(mapped);
						} else if (item.length > 0) {
							extra.push(item);
						}
					}
					if (selected.length > 0) content[q.id] = selected;
					if (extra.length > 0) content[otherId] = extra.join("\n");
					if (
						mandatory.has(q.id) &&
						!Object.hasOwn(content, q.id) &&
						!Object.hasOwn(content, otherId)
					)
						return;
				}
				if (mandatory.has(otherId) && !Object.hasOwn(content, otherId)) return;
			}
			return content;
		},
	};
}

export function elicitationQuestions(request: CreateElicitationRequest) {
	if (request.mode !== "form") return null;
	const schema = request.requestedSchema;
	if (!schema || typeof schema !== "object" || !("properties" in schema))
		return null;
	const { properties, required, title } = schema as {
		properties?: Record<string, ElicitationPropertySchema>;
		required?: string[] | null;
		title?: string | null;
	};
	const entries = Object.entries(properties ?? {});
	if (!entries.length || entries.length > MAX_QUESTIONS) return null;
	const mandatory = new Set(required ?? []);
	const fields = new Map<string, Field & { skip?: string }>();
	for (const [id, property] of entries) {
		if (
			!/^[\w.-]{1,120}$/.test(id) ||
			Object.hasOwn(Object.prototype, id) ||
			id === "prototype" ||
			!property ||
			typeof property !== "object"
		)
			return null;
		const field = formField(id, property);
		if (!field) return null;
		if (mandatory.has(id)) fields.set(id, field);
		else {
			if (field.prompt.options.length >= MAX_CHOICES) return null;
			fields.set(id, { ...field, skip: skipOption(field) });
		}
	}
	if ([...mandatory].some((id) => !fields.has(id))) return null;
	return {
		prompt: {
			kind: "question",
			title: (title?.trim() || request.message.trim()).slice(0, 300),
			questions: [...fields.values()].map((f) => f.prompt),
		} satisfies InteractionPrompt,
		answer(answers: Record<string, string[]>) {
			const content: Array<[string, ElicitationContentValue]> = [];
			for (const [id, field] of fields) {
				const values = Object.hasOwn(answers, id) ? answers[id]! : [];
				if (
					field.skip &&
					(!values.length || (values.length === 1 && values[0] === field.skip))
				)
					continue;
				if (field.skip && values.includes(field.skip)) return;
				const v = field.convert(values);
				if (v === undefined) return;
				content.push([id, v]);
			}
			return Object.fromEntries(content);
		},
	};
}
