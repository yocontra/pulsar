import { describe, expect, test } from "bun:test";
import {
	billableTokens,
	costOf,
	DEFAULT_PRICES,
	normalizeModel,
	type Price,
	priceFor,
	priceTable,
} from "../src/usage-prices.ts";

const table = priceTable({});
const price = (model: string) => priceFor(model, table);
const M = 1_000_000;

describe("prices", () => {
	test("default price table entries are normalized, finite, non-negative, and self-matching", () => {
		for (const [key, p] of Object.entries(DEFAULT_PRICES)) {
			expect(normalizeModel(key)).toBe(key);
			expect(price(key)).toBe(p as Price);
			for (const v of Object.values(p))
				expect(Number.isFinite(v) && v >= 0).toBe(true);
			expect(p.cacheWrite5m).toBeGreaterThan(0);
			expect(p.cacheWrite1h).toBeGreaterThan(0);
		}
	});

	test("model matching across providers, antigravity aliases, and custom overrides", () => {
		const checks: Array<[string, keyof Price | null, number | null]> = [
			["openai/gpt-6.2-sol", "input", 2],
			["GPT-6.2-Sol-2026-10-01", "input", 2],
			["opencode/gpt-6.2-astra", "output", 40],
			["gpt-5.5-pro", "cacheRead", 30],
			["gpt-5.3-codex", "output", 14],
			["gpt-5-search-api", null, null],
			["gpt-6.3-sol", null, null],
			["opencode-go/deepseek-v4.1-flash", "output", 0.6],
			["deepseek-v4.1-flash-1017", "cacheRead", 0.003],
			["deepseek-v4.1-flash-free", null, null],
			["google/gemini-3.1-pro-preview", "output", 12],
			["xai/grok-4.7", "cacheRead", 0.5],
			["opencode-go/kimi-k3", "cacheWrite5m", 3],
			["qwen3.8-max", "cacheWrite1h", 2.5],
			["glm-5.3", "input", 1.4],
			["anthropic/claude-opus-5-5", "input", 4],
			["local/heretic-pure", null, null],
			["", null, null],
		];
		for (const [model, field, want] of checks)
			expect(field ? price(model)?.[field] : price(model), model).toBe(want);

		const alias = "claude-sonnet-5-5-medium";
		expect(priceFor(alias, table, "antigravity")?.cacheRead).toBe(0.2);
		expect(priceFor(alias, table, "pi")).toBeNull();
		expect(
			priceFor("claude-sonnet-5-5-preview", table, "antigravity"),
		).toBeNull();
		expect(
			priceFor(alias, priceTable({ [alias]: null }), "antigravity"),
		).toBeNull();

		const custom = priceTable({
			"acme-coder": {
				input: 1,
				output: 2,
				cacheRead: 0.1,
				cacheWrite5m: 1,
				cacheWrite1h: 1,
			},
			"gpt-6.2-sol": null,
		});
		expect([
			priceFor("acme-coder-2", custom)?.output,
			priceFor("acme-coder-mini", custom),
			priceFor("gpt-6.2-sol", custom),
		]).toEqual([2, null, null]);
	});

	test("a long context keeps the tokens with no known tier", () => {
		const zero = {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite5m: 0,
			cacheWrite1h: 0,
		};
		const extra = { inputUnspecified: 500, cacheWriteUnspecified: 1000 };
		const t = { ...zero, ...extra, input: 10, longContext: zero };
		expect(billableTokens(t, "claude", "claude-haiku-5-5", true)).toEqual({
			...zero,
			...extra,
			input: 10,
		});
	});

	test("costOf computes token costs and falls back write price to input", () => {
		expect(
			costOf(
				{
					input: 2 * M,
					cacheRead: 10 * M,
					cacheWrite5m: M,
					cacheWrite1h: 0,
					output: M,
				},
				price("gpt-6.2-sol") as Price,
			),
		).toBeCloseTo(17.5, 9);
		expect(
			costOf(
				{ input: M, cacheRead: M, cacheWrite5m: M, cacheWrite1h: M, output: M },
				price("deepseek-v4.1-flash") as Price,
			),
		).toBeCloseTo(1.053, 9);
	});
});
