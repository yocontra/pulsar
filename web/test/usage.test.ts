import { describe, expect, test } from "bun:test";
import type { UsageReport, UsageRow } from "../src/api/types.ts";
import {
	bucketLabel,
	buckets,
	byHarness,
	byModel,
	cacheHitRate,
	cacheRateLabel,
	cacheSavings,
	compact,
	costByType,
	filterRows,
	groupAmount,
	money,
	percent,
	processed,
	series,
	totals,
	usageSourceLabel,
	usageTotalsList,
} from "../src/usage/model.ts";

const DAY = 86_400_000;
const FROM = Date.UTC(2026, 10, 13);
const row = (p: Partial<UsageRow>): UsageRow => ({
	machine: "m1",
	harness: "claude",
	model: "claude-opus-5-5",
	t: FROM,
	input: 0,
	cacheRead: 0,
	cacheWrite5m: 0,
	cacheWrite1h: 0,
	output: 0,
	records: 1,
	cost: 0,
	...p,
});
const report: UsageReport = {
	period: "7d",
	from: FROM,
	to: FROM + 6 * DAY + 3_600_000,
	bucket: "day",
	rows: [
		row({ input: 1e6, cost: 4 }),
		row({ t: FROM + 2 * DAY, cacheRead: 1e6, cost: 0.2 }),
		row({
			machine: "m2",
			harness: "codex",
			model: "gpt-6",
			input: 500,
			cost: null,
			records: 3,
		}),
	],
	sessions: [
		{ machine: "m1", harness: "claude", count: 2 },
		{ machine: "m2", harness: "codex", count: 1 },
	],
	machines: [
		{ id: "m1", name: "studio", error: null },
		{ id: "m2", name: "mini", error: null },
	],
	prices: [
		{
			model: "claude-opus-5-5",
			input: 4,
			output: 20,
			cacheRead: 0.2,
			cacheWrite5m: 5,
			cacheWrite1h: 8,
			source: "default",
		},
	],
	scannedAt: 1,
	scanning: false,
};

describe("usage model", () => {
	test("source labels, totals, shares, chart series, cache math, and formatting", () => {
		const mixed = [
			row({ cost: 4 }),
			row({
				model: "llama|local",
				cost: 0,
				tokenSource: "local",
				costSource: "local",
			}),
			row({ model: "unknown", cost: null }),
		];
		expect(usageSourceLabel("cost", mixed)).toBe(
			"API estimate · Local inference · Cost unavailable",
		);
		expect(usageSourceLabel("tokens", mixed)).toBe(
			"reported tokens · local tokens",
		);
		expect(
			usageSourceLabel("cost", [row({ cost: 0.5, costSource: "reported" })]),
		).toBe("Agent-reported cost");

		const t = totals(report, report.rows, { machine: null, harness: null });
		expect(t.cost).toBeCloseTo(4.2, 6);
		expect([t.unpricedRecords, t.sessions]).toEqual([3, 3]);
		expect(t.unpricedModels).toEqual(["gpt-6"]);
		expect(
			totals(
				report,
				filterRows(report.rows, { machine: null, harness: "codex" }),
				{ machine: null, harness: "codex" },
			).sessions,
		).toBe(1);
		expect(
			filterRows(report.rows, { machine: "m1", harness: null }),
		).toHaveLength(2);

		const counts = {
			input: 60_000,
			cacheRead: 50_000,
			output: 1000,
			cacheWrite5m: 0,
			cacheWrite1h: 0,
		};
		const rate = {
			model: "claude-haiku-5-5",
			input: 0.1,
			output: 0.5,
			cacheRead: 0.01,
			cacheWrite5m: 0.125,
			cacheWrite1h: 0.2,
		};
		const lcRows = [
			row({ ...counts, model: rate.model, longContext: counts, cost: 0.035 }),
		];
		expect(
			Object.values(
				costByType(lcRows, [{ ...rate, source: "default" }]),
			).reduce((a, b) => a + b),
		).toBeCloseTo(0.035);
		expect(cacheSavings(lcRows, [{ ...rate, source: "default" }])).toBeCloseTo(
			0.0225,
		);
		expect(cacheSavings(lcRows, [{ ...rate, source: "custom" }])).toBeCloseTo(
			0.0045,
		);

		expect([
			byHarness(report.rows, "cost")[0]!.key,
			byHarness(report.rows, "cost")[0]!.share,
		]).toEqual(["claude", 1]);
		expect(byModel(report.rows, "tokens").map((g) => g.key)).toEqual([
			"claude-opus-5-5",
			"gpt-6",
		]);
		expect(buckets(report)).toHaveLength(7);
		expect(
			series(report, report.rows, "cost").series.find(
				(x) => x.key === "claude",
			)!.points,
		).toEqual([4, 0, 0.2, 0, 0, 0, 0]);

		const u = {
			input: 1,
			cacheRead: 3,
			cacheWrite5m: 0,
			cacheWrite1h: 0,
			cacheWriteUnspecified: 2,
			output: 9,
			records: 1,
		};
		expect([cacheHitRate(u), processed(u)]).toEqual([0.5, 15]);
		expect(
			totals(report, [row(u), row(u)], { machine: null, harness: null }).tokens
				.cacheWriteUnspecified,
		).toBe(4);
		expect(cacheSavings(report.rows, report.prices)).toBeCloseTo(3.8, 6);
		expect(
			cacheHitRate({
				input: 1,
				cacheRead: 3,
				cacheWrite5m: 0,
				cacheWrite1h: 0,
				output: 9,
				records: 1,
			}),
		).toBe(0.75);

		expect([money(0), money(0.004), money(12.345), money(12345.6)]).toEqual([
			"$0",
			"<$0.01",
			"$12.35",
			"$12,346",
		]);
		expect([
			compact(950),
			compact(1500),
			compact(2_000_000),
			compact(326_464_571),
		]).toEqual(["950", "1.5K", "2M", "326M"]);
		expect([percent(0.004), percent(0.5)]).toEqual(["<1%", "50%"]);
	});
});

test("unknown costs stay distinct from zero and cache rates require a complete split", () => {
	const [priced, unknown] = byHarness(report.rows, "cost");
	expect(groupAmount(priced!, "cost", money)).toBe("$4.20");
	expect(groupAmount(unknown!, "cost", money)).toBe("No price");
	expect(
		groupAmount(byHarness([row({ cost: 0 })], "cost")[0]!, "cost", money),
	).toBe("$0");
	expect(
		groupAmount(
			byHarness([row({ cost: 1 }), row({ cost: null })], "cost")[0]!,
			"cost",
			money,
		),
	).toBe("$1.00 subtotal");
	const t = row({
		input: 20,
		cacheRead: 60,
		cacheWriteUnspecified: 20,
		output: 8,
	});
	expect(cacheRateLabel(t)).toBe("60%");
	expect(cacheRateLabel({ ...t, inputUnspecified: 8 })).toBe("—");
	expect(cacheRateLabel(row({ output: 10 }))).toBe("—");
	expect(Object.fromEntries(usageTotalsList(report, [t], t))).toMatchObject({
		"Other input": "40",
		"Processed tokens": "108",
	});
});

test("a day label is the day that the daemon counted, also before a clock change", () => {
	// Los Angeles in summer: the daemon starts each day at 07:00 UTC, also in
	// February, when that is 23:00 of the day before.
	const zone = process.env.TZ;
	process.env.TZ = "America/Los_Angeles";
	try {
		const start = Date.UTC(2026, 1, 10, 7);
		expect(bucketLabel(start, "day", -420)).toMatch(/10/);
		expect(bucketLabel(Date.UTC(2026, 6, 10, 7), "day", -420)).toMatch(/10/);
	} finally {
		if (zone === undefined) delete process.env.TZ;
		else process.env.TZ = zone;
	}
});
