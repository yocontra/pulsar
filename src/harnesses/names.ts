import { slug } from "../git.ts";

export type NameSource = "user" | "auto";

export const NAME_KEY = "harnessName";
export const NAME_SOURCE_KEY = "harnessNameSource";

const MAX_NAME = 40;

const PLACEHOLDERS = [/^new session\b/i, /^child session\b/i, /^untitled\b/i];

const DANGLING = new Set([
	"a",
	"an",
	"and",
	"as",
	"at",
	"by",
	"for",
	"from",
	"in",
	"into",
	"of",
	"on",
	"or",
	"the",
	"to",
	"with",
]);

export function harnessNameOf(
	meta: Record<string, string> | undefined,
): { raw: string; source: NameSource } | null {
	const raw = meta?.[NAME_KEY] ?? meta?.claudeName;
	if (!raw?.trim()) return null;
	const source = meta?.[NAME_SOURCE_KEY] === "auto" ? "auto" : "user";
	return { raw, source };
}

export function pulsarNameFor(
	meta: Record<string, string> | undefined,
): string | null {
	const raw = meta?.[NAME_KEY];
	if (raw?.trim())
		return nameFromHarness(
			raw,
			meta?.[NAME_SOURCE_KEY] === "auto" ? "auto" : "user",
		);
	const claude = meta?.claudeName?.trim();
	return claude ? slug(claude) || claude : null;
}

export function nameFromHarness(
	raw: string,
	source: NameSource = "user",
): string | null {
	let text = raw.replace(/\s+/g, " ").trim();
	if (!text || PLACEHOLDERS.some((p) => p.test(text))) return null;
	text = text.replace(/^[^\p{L}\p{N}]+/u, "");
	if (source === "auto") text = text.replace(/^[A-Z0-9]{2,12}:\s+(?=\S)/, "");
	let name = slug(text);
	if (name.length > MAX_NAME) {
		const cut = name.slice(0, MAX_NAME + 1);
		const at = cut.lastIndexOf("-");
		name = at > 0 ? cut.slice(0, at) : name.slice(0, MAX_NAME);
		const words = name.split("-");
		while (words.length > 1 && DANGLING.has(words.at(-1) ?? "")) words.pop();
		name = words.join("-");
	}
	name = name.replace(/^[-.]+|[-.]+$/g, "");
	return /[a-z0-9]/.test(name) ? name : null;
}
