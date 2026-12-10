/** Model prices (USD per million tokens) for the usage API estimate. */

export const ACP_UNATTRIBUTED_MODEL = "Unattributed ACP usage";

export interface Price {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite5m: number;
	cacheWrite1h: number;
}

function anthropic(
	input: number,
	output: number,
	cacheRead = input * 0.1,
): Price {
	return {
		input,
		output,
		cacheRead,
		cacheWrite5m: input * 1.25,
		cacheWrite1h: input * 2,
	};
}

function listed(
	input: number,
	cacheRead: number | null,
	output: number,
	write = input,
	write1h = write,
): Price {
	return {
		input,
		output,
		cacheRead: cacheRead ?? input,
		cacheWrite5m: write,
		cacheWrite1h: write1h,
	};
}

function group(models: string[], price: Price): [string, Price][] {
	return models.map((m) => [m, price]);
}

/** Default standing API prices (Nov 2026); unpriced models stay null. */
export const DEFAULT_PRICES: Record<string, Price> = Object.fromEntries([
	// Google Gemini Enterprise (Antigravity)
	["antigravity:claude-opus-5-5", listed(4, 0.2, 20, 5, 8)],
	["antigravity:claude-sonnet-5-5", listed(2, 0.2, 10, 2.5, 4)],
	// Anthropic
	...group(["claude-fable-5-2", "claude-mythos-5-2"], anthropic(8, 40, 0.2)),
	...group(["claude-fable-5-1", "claude-mythos-5-1"], anthropic(10, 50, 0.25)),
	["claude-fable-5", anthropic(10, 50)],
	["claude-opus-5-5", anthropic(4, 20, 0.2)],
	...group(
		["claude-opus-5", "claude-opus-4-8", "claude-opus-4-7", "claude-opus-4-6"],
		anthropic(5, 25),
	),
	["claude-sonnet-5-5", anthropic(2, 10, 0.1)],
	["claude-sonnet-5", anthropic(2, 10)],
	["claude-sonnet-4-6", anthropic(3, 15)],
	["claude-haiku-5-5", anthropic(0.1, 0.5)],
	["claude-haiku-4-5", anthropic(1, 5)],
	// OpenAI
	["gpt-6.2-astra", listed(8, 0.4, 40, 10, 20)],
	...group(["gpt-6.2-sol", "gpt-6.1-sol"], listed(2, 0.1, 10, 2.5, 5)),
	["gpt-6.1-terra", listed(1, 0.05, 5, 1.25, 2.5)],
	["gpt-6-astra", listed(10, 1, 50, 12.5, 25)],
	["gpt-6-sol", listed(2, 0.2, 10, 2.5, 5)],
	["gpt-6-luna", listed(0.1, 0.01, 0.5, 0.125, 0.25)],
	["gpt-5.6-terra", listed(2, 0.2, 12, 2.5, 5)],
	["gpt-5.6-luna", listed(0.2, 0.02, 1.2, 0.25, 0.5)],
	["gpt-5.5", listed(5, 0.5, 30)],
	...group(["gpt-5.5-pro", "gpt-5.4-pro"], listed(30, null, 180)),
	["gpt-5.4", listed(2.5, 0.25, 15)],
	["gpt-5.4-mini", listed(0.75, 0.075, 4.5)],
	["gpt-5.4-nano", listed(0.2, 0.02, 1.25)],
	...group(
		["gpt-5.3-codex", "gpt-5.2", "gpt-5.3-codex-spark", "gpt-5.2-codex"],
		listed(1.75, 0.175, 14),
	),
	["gpt-5.2-pro", listed(21, null, 168)],
	...group(["gpt-5.1", "gpt-5"], listed(1.25, 0.125, 10)),
	["gpt-5-mini", listed(0.25, 0.025, 2)],
	["gpt-5-nano", listed(0.05, 0.005, 0.4)],
	["gpt-5-pro", listed(15, null, 120)],
	...group(["gpt-5.1-codex", "gpt-5-codex"], listed(1.07, 0.107, 8.5)),
	["gpt-5.1-codex-max", listed(1.25, 0.125, 10)],
	["gpt-5.1-codex-mini", listed(0.25, 0.025, 2)],
	// DeepSeek
	...group(["deepseek-flash", "deepseek-v4.1-flash"], listed(0.15, 0.003, 0.6)),
	["deepseek-v4-pro", listed(0.66, 0.022, 1.98)],
	["deepseek-v4-flash-0731", listed(0.13, null, 0.26)],
	// Google Gemini API
	["gemini-4-neon", listed(3, 0.15, 15)],
	...group(["gemini-4-carbon", "gemini-4-argon"], listed(4, 0.2, 20)),
	["gemini-4-hydrogen", listed(1.5, 0.075, 7.5)],
	...group(["gemini-3.8-flash", "gemini-3.6-flash"], listed(1.5, 0.15, 7.5)),
	["gemini-3.5-flash-lite", listed(0.3, 0.03, 2.5)],
	["gemini-3.1-flash-lite", listed(0.25, 0.025, 1.5)],
	["gemini-3.1-pro-preview", listed(2, 0.2, 12)],
	["gemini-3-flash-preview", listed(0.5, 0.05, 3)],
	// xAI
	...group(["grok-4.7", "grok-4.6"], listed(2, 0.5, 6)),
	["grok-4.5", listed(2, 0.3, 6)],
	...group(
		[
			"grok-4.3",
			"grok-4.20-0309-reasoning",
			"grok-4.20-0309-non-reasoning",
			"grok-4.20-multi-agent-0309",
		],
		listed(1.25, 0.2, 2.5),
	),
	["grok-build-0.1", listed(1, 0.2, 2)],
	// Open-weight & other (OpenCode Zen)
	["gemini-3.5-flash", listed(1.5, 0.15, 9)],
	["glm-5.3", listed(1.4, 0.26, 4.4)],
	["glm-5.3-flash", listed(0.15, 0.03, 0.5)],
	["kimi-k3", listed(3, 0.3, 15, 3)],
	["kimi-k2.7-code", listed(0.95, 0.19, 4)],
	["kimi-k2.6", listed(0.95, 0.16, 4)],
	["kimi-k2.5", listed(0.6, 0.1, 3)],
	...group(
		["minimax-m3", "minimax-m2.7", "minimax-m2.5"],
		listed(0.3, 0.06, 1.2),
	),
	["mistral-large-4", listed(1.36, 0.14, 4.18)],
	["qwen3.8-max", listed(2, 0.25, 6, 2.5)],
	["qwen3.8-flash", listed(0.15, 0.016, 0.47, 0.2)],
	["qwen3.6-plus", listed(0.5, 0.05, 3, 0.625)],
	["qwen3.5-plus", listed(0.2, 0.02, 1.2, 0.25)],
]);

/**
 * Appended to the model id of a record a local model answered (see
 * src/usage/local.ts), like Claude's `[1m]`. Kept here so the web app
 * can read it without the scanner's file access.
 */
export const LOCAL_TAG = "[local]";

export const isLocalModel = (model: string) => model.endsWith(LOCAL_TAG);

/** The model id without the local tag, for display. */
export const modelName = (model: string) =>
	isLocalModel(model) ? model.slice(0, -LOCAL_TAG.length) : model;

export const tagLocal = (model: string) =>
	isLocalModel(model) ? model : `${model}${LOCAL_TAG}`;

/** What a local model's tokens cost. */
export const LOCAL_PRICE: Price = {
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite5m: 0,
	cacheWrite1h: 0,
};

/** Price fields, for validating an edit. */
export const PRICE_FIELDS = [
	"input",
	"output",
	"cacheRead",
	"cacheWrite5m",
	"cacheWrite1h",
] as const;

/**
 * Model ids as harnesses write them: a provider prefix (`anthropic/…`,
 * `openai/…`, `opencode-go/…`, `anthropic.…` on Bedrock), a date suffix
 * (`-20260101`, `@20260101`, `-2026-01-01`), `-latest`, or a `[1m]` tag.
 */
export function normalizeModel(model: string): string {
	let m = model.trim().toLowerCase();
	m = m.replace(/\[[^\]]*\]$/, "");
	const slash = m.lastIndexOf("/");
	if (slash >= 0) m = m.slice(slash + 1);
	m = m.replace(/^(?:us\.|eu\.|global\.)?anthropic\./, "");
	m = m.replace(/-latest$/, "");
	m = m
		.replace(/[-@]\d{8}$/, "")
		.replace(/-\d{4}-\d{2}-\d{2}$/, "")
		.replace(/-v\d+(?::\d+)?$/, "");
	return m;
}

/** What may follow a table key in a model id it covers: version numbers or a date. */
const VERSION_TAIL = /^\d+(?:[-.]\d+)*$/;

/**
 * The price for a model: the table key that is the model id, or else the
 * longest key the id extends with a version number or date
 * (`claude-opus-4` covers `claude-opus-4-8`, `deepseek-v4.1-flash` covers
 * `deepseek-v4.1-flash-1017`). A variant name after the key never matches,
 * so `gpt-5` does not price `gpt-5-mini` or `gpt-5-search-api`. Custom
 * entries win over defaults with the same key. A local model's tokens
 * cost nothing. Null when nothing matches (unpriced).
 */
export function priceFor(
	model: string,
	table: ReadonlyMap<string, Price | null>,
	harness?: string,
): Price | null {
	if (model === ACP_UNATTRIBUTED_MODEL) return null;
	if (isLocalModel(model)) return LOCAL_PRICE;
	const m = normalizeModel(model);
	const exact = table.get(m);
	if (exact !== undefined) return exact;
	if (harness === "antigravity") {
		const tier = /^(claude-(?:opus|sonnet)-5-5)-(?:low|medium|high)$/.exec(m);
		if (tier) return table.get(`antigravity:${tier[1]}`) ?? null;
	}
	let best: { key: string; price: Price | null } | null = null;
	for (const [key, price] of table) {
		if (!m.startsWith(`${key}-`)) continue;
		if (!VERSION_TAIL.test(m.slice(key.length + 1))) continue;
		if (!best || key.length > best.key.length) best = { key, price };
	}
	return best?.price ?? null;
}

/** Defaults overlaid with the operator's edits (a custom null removes a default). */
export function priceTable(
	custom: Record<string, Price | null>,
): Map<string, Price | null> {
	const table = new Map<string, Price | null>(Object.entries(DEFAULT_PRICES));
	for (const [model, price] of Object.entries(custom)) table.set(model, price);
	return table;
}

export interface TokenCounts {
	inputUnspecified?: number;
	cacheWriteUnspecified?: number;
	input: number;
	cacheRead: number;
	cacheWrite5m: number;
	cacheWrite1h: number;
	output: number;
}

/** Anthropic applies the fivefold Haiku 5.5 rate to the entire request
 * above 100K input tokens, including cache reads and writes.
 * https://platform.claude.com/docs/en/about-claude/pricing */
export function hasHaikuContextTier(model: string): boolean {
	return /^(?:anthropic\/)?claude-haiku-5-5(?:[-@]\d{8}|-\d{4}-\d{2}-\d{2}|-latest)?(?:\[1m\])?$/i.test(
		model,
	);
}

export const cacheWrites = (t: TokenCounts) =>
	t.cacheWrite5m + t.cacheWrite1h + (t.cacheWriteUnspecified ?? 0);

/** Every token the models read or wrote. */
export const processed = (t: TokenCounts) =>
	t.input + (t.inputUnspecified ?? 0) + t.cacheRead + cacheWrites(t) + t.output;

/** Dollars for some tokens at a price. */
export function costOf(t: TokenCounts, p: Price): number {
	const cost = tokenCosts(t, p);
	return cost.input + cost.output + cost.cacheRead + cost.cacheWrite;
}

export function tokenCosts(t: TokenCounts, p: Price) {
	return {
		input: (t.input * p.input) / 1_000_000,
		output: (t.output * p.output) / 1_000_000,
		cacheRead: (t.cacheRead * p.cacheRead) / 1_000_000,
		cacheWrite:
			(t.cacheWrite5m * p.cacheWrite5m + t.cacheWrite1h * p.cacheWrite1h) /
			1_000_000,
	};
}

/** Adds the long-context billing weight without changing the recorded token counts. */
export function billableTokens(
	t: TokenCounts & { longContext?: TokenCounts },
	harness: string,
	model: string,
	defaultPrice: boolean,
): TokenCounts {
	const long = t.longContext;
	if (
		!long ||
		harness !== "claude" ||
		!defaultPrice ||
		!hasHaikuContextTier(model)
	)
		return t;
	return {
		input: t.input + 4 * long.input,
		output: t.output + 4 * long.output,
		cacheRead: t.cacheRead + 4 * long.cacheRead,
		cacheWrite5m: t.cacheWrite5m + 4 * long.cacheWrite5m,
		cacheWrite1h: t.cacheWrite1h + 4 * long.cacheWrite1h,
	};
}
