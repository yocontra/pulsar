import { describe, expect, test } from "bun:test";
import type { UsageRow } from "../src/api/types.ts";
import {
	axisMoney,
	chartTicks,
	compact,
	machineGap,
	niceMax,
	usageSummary,
} from "../src/usage/model.ts";

// The plot is 224 units high with 8 units above the top value (UsageChart).
const H = 224;
const HEADROOM = 8 / H;
// The chart draws a value at this distance from the top of the plot.
const yOf = (v: number, top: number) => 1 - (v / top) * (1 - HEADROOM);

describe("usage chart y axis (PF-01)", () => {
	test("each label is at the position of its own value", () => {
		const top = niceMax(87.4);
		expect(top).toBe(100);
		const ticks = chartTicks(top, axisMoney, HEADROOM);
		expect(ticks.map((t) => t.label)).toEqual([
			"$0",
			"$25",
			"$50",
			"$75",
			"$100",
		]);
		for (const t of ticks) expect(t.pos).toBeCloseTo(yOf(t.value, top), 10);
		// "$0" is on the baseline, and "$25" is a quarter of the way up.
		expect(ticks[0]!.pos).toBe(1);
		expect(ticks[1]!.pos).toBeCloseTo(1 - 0.25 * (1 - HEADROOM), 10);
		expect(ticks.at(-1)!.pos).toBeCloseTo(HEADROOM, 10);
	});

	test("labels keep the cents only when a tick needs them", () => {
		expect(chartTicks(2, axisMoney).map((t) => t.label)).toEqual([
			"$0",
			"$0.50",
			"$1.00",
			"$1.50",
			"$2.00",
		]);
		expect(chartTicks(2000, axisMoney).map((t) => t.label)).toEqual([
			"$0",
			"$500",
			"$1,000",
			"$1,500",
			"$2,000",
		]);
		expect(chartTicks(0.01, axisMoney).map((t) => t.label)).toEqual([
			"$0",
			"$0.0025",
			"$0.0050",
			"$0.0075",
			"$0.0100",
		]);
	});

	test("no two ticks have the same label on a small scale", () => {
		for (const top of [1, 2, 5, 10, 20, 50, 1000, 2_000_000]) {
			const labels = chartTicks(top, compact).map((t) => t.label);
			expect(new Set(labels).size).toBe(labels.length);
			expect(labels[0]).toBe("0");
		}
		// One token cannot be cut in four: only the ends stay.
		expect(chartTicks(1, compact).map((t) => t.value)).toEqual([0, 1]);
		expect(chartTicks(2, compact).map((t) => t.value)).toEqual([0, 1, 2]);
	});

	test("an empty chart has only the baseline", () => {
		expect(chartTicks(niceMax(0), axisMoney, HEADROOM)).toEqual([
			{ value: 0, pos: 1, label: "$0" },
		]);
	});
});

const row = (p: Partial<UsageRow>): UsageRow => ({
	machine: "m1",
	harness: "claude",
	model: "claude-opus-5-5",
	t: 0,
	input: 0,
	cacheRead: 0,
	cacheWrite5m: 0,
	cacheWrite1h: 0,
	output: 0,
	records: 1,
	cost: 1,
	...p,
});

describe("usage summary line", () => {
	test("says where the total comes from and what it leaves out", () => {
		expect(usageSummary("cost", [row({})], 35)).toEqual({
			main: "35 sessions. Estimated from API prices.",
			excluded: null,
		});
		const mixed = usageSummary(
			"cost",
			[
				row({}),
				row({ model: "qwen3.8:27b", cost: 0, costSource: "local" }),
				row({ harness: "codex", model: "gpt-6", cost: null }),
			],
			1,
		);
		expect(mixed.main).toBe(
			"1 session. Estimated from API prices. Local models cost $0.",
		);
		expect(mixed.excluded).toMatch(/^Not included: .+ \(no price set\)\.$/);
		expect(mixed.main).not.toContain("unavailable");
		expect(usageSummary("tokens", [row({})], 2).main).toBe(
			"2 sessions. Token counts come from the agents.",
		);
	});

	test("a machine that is not counted gets a plain reason", () => {
		expect(machineGap("mbp-b is asleep")).toBe("is asleep");
		expect(machineGap("ECONNREFUSED 10.0.0.2")).toBe("did not answer");
	});
});
