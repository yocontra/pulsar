import type { PublicAgent } from "./types.ts";

export type Term = { key: string; value: string };

export type Selector =
	| { kind: "all" }
	| { kind: "terms"; terms: Term[] }
	| { kind: "name"; value: string };

const FIELD_KEYS = new Set([
	"harness",
	"project",
	"branch",
	"machine",
	"status",
	"name",
	"id",
]);

function textTerm(part: string): Term | null {
	if (part.startsWith("~") && part.length > 1)
		return { key: "q", value: part.slice(1) };
	if (/^#\w+$/.test(part)) return { key: "q", value: part.slice(1) };
	return null;
}

const SELECTOR_CACHE_MAX = 512;
const selectorCache = new Map<string, Selector>();
const ALL_SELECTOR: Selector = { kind: "all" };

export function parseSelector(input: string): Selector {
	const cached = selectorCache.get(input);
	if (cached) return cached;
	const text = input.trim();
	let parsed: Selector;
	if (text === "" || text === "*") {
		parsed = ALL_SELECTOR;
	} else {
		const parts = text.split(/[\s,]+/).filter(Boolean);
		if (
			parts.length === 1 &&
			!parts[0]!.includes("=") &&
			!textTerm(parts[0]!)
		) {
			parsed = { kind: "name", value: parts[0]!.replace(/^@/, "") };
		} else {
			const terms = parts.map((part): Term => {
				const t = textTerm(part);
				if (t) return t;
				const eq = part.indexOf("=");
				if (eq <= 0) return { key: "tag", value: part };
				return {
					key: part.slice(0, eq).toLowerCase(),
					value: part.slice(eq + 1),
				};
			});
			parsed = { kind: "terms", terms };
		}
	}
	if (selectorCache.size >= SELECTOR_CACHE_MAX) selectorCache.clear();
	selectorCache.set(input, parsed);
	return parsed;
}

function valueMatches(actual: string | null | undefined, wanted: string) {
	if (actual == null) return false;
	const a = actual.toLowerCase();
	const w = wanted.toLowerCase();
	return w.endsWith("*") ? a.startsWith(w.slice(0, -1)) : a === w;
}

function tagMatches(tags: string[], wanted: string) {
	return tags.some((t) => valueMatches(t, wanted));
}

function contains(haystack: Array<string | null | undefined>, needle: string) {
	const n = needle.toLowerCase();
	return haystack.some((h) => h?.toLowerCase().includes(n));
}

function termMatches(agent: PublicAgent, term: Term): boolean {
	if (term.key !== "tag" && term.value.includes("|")) {
		const alternatives = term.value.split("|").filter(Boolean);
		if (alternatives.length > 0)
			return alternatives.some((value) =>
				singleTermMatches(agent, { key: term.key, value }),
			);
	}
	return singleTermMatches(agent, term);
}

function singleTermMatches(agent: PublicAgent, { key, value }: Term): boolean {
	if (key === "tag") return tagMatches(agent.tags, value);
	if (key === "q" || key === "text") {
		return contains(
			[
				agent.name,
				agent.id,
				agent.branch,
				agent.project,
				agent.model,
				agent.activity,
				...agent.tags,
			],
			value,
		);
	}
	if (key === "activity") return contains([agent.activity], value);
	if (key === "model")
		return value.endsWith("*")
			? valueMatches(agent.model, value)
			: contains([agent.model], value);
	if (key === "machine" && agent.machine == null)
		return tagMatches(agent.tags, `machine:${value}`);
	if (FIELD_KEYS.has(key)) {
		const field = agent[key as keyof PublicAgent];
		return valueMatches(typeof field === "string" ? field : null, value);
	}
	return tagMatches(agent.tags, `${key}:${value}`);
}

export function matches(agent: PublicAgent, selector: Selector): boolean {
	switch (selector.kind) {
		case "all":
			return true;
		case "name":
			return (
				valueMatches(agent.name, selector.value) ||
				agent.id === selector.value ||
				tagMatches(agent.tags, selector.value)
			);
		case "terms":
			return selector.terms.every((t) => termMatches(agent, t));
	}
}

export function withoutKey(selector: Selector, key: string): Selector {
	if (selector.kind === "all") return selector;
	if (selector.kind === "name")
		return key === "tag" || key === "name" ? { kind: "all" } : selector;
	const terms = selector.terms.filter((t) => t.key !== key);
	return terms.length ? { kind: "terms", terms } : { kind: "all" };
}

export function isBroadcast(selector: Selector): boolean {
	return selector.kind === "all";
}
