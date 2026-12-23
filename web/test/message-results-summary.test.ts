import { expect, test } from "bun:test";
import { RECEIPT_STATES } from "../../src/types.ts";
import {
	BUCKET_LABEL,
	BUCKET_OF,
	BUCKET_TONE,
	BUCKETS,
	bucketCounts,
	bucketOf,
	filterOptions,
	filterRows,
	toggleAll,
	toggleOne,
} from "../src/features/broadcast-results/summary.ts";

test("every status the server sends belongs to one group with a plain label", () => {
	for (const state of RECEIPT_STATES) {
		const bucket = BUCKET_OF[state];
		expect(BUCKETS).toContain(bucket);
		expect(BUCKET_LABEL[bucket]).toMatch(/^[A-Z][a-z]+$/);
		// Amber means "needs you" only.
		expect(BUCKET_TONE[bucket] as string).not.toBe("needs-you");
	}
	expect(bucketOf("a-new-status")).toBe("unknown");
});

test("the counts add up to the number of agents and match the filtered rows", () => {
	const rows = RECEIPT_STATES.flatMap((state, i) =>
		Array.from({ length: (i % 3) + 1 }, (_, n) => ({
			agentId: `${state}-${n}`,
			state,
		})),
	);
	const totals: Record<string, number> = {};
	for (const row of rows) totals[row.state] = (totals[row.state] ?? 0) + 1;
	const counts = bucketCounts(totals);
	expect(Object.values(counts).reduce((a, b) => a + b, 0)).toBe(rows.length);
	const options = filterOptions(totals, rows.length);
	expect(options[0]).toEqual({
		value: "all",
		label: "All",
		count: rows.length,
	});
	expect(options.map((o) => o.value)).toEqual(["all", ...BUCKETS]);
	for (const o of options)
		expect(filterRows(rows, o.value)).toHaveLength(o.count);
});

test("a group with no agents has no filter, but the current filter stays", () => {
	const totals = { replied: 2, held: 1, queued: 3 };
	expect(filterOptions(totals, 6).map((o) => [o.label, o.count])).toEqual([
		["All", 6],
		["Replied", 2],
		["Waiting", 4],
	]);
	expect(filterOptions(totals, 6, "failed").at(-1)).toEqual({
		value: "failed",
		label: "Failed",
		count: 0,
	});
	expect(filterOptions({}, 0)).toHaveLength(1);
});

test("select all shown adds and removes only the shown rows", () => {
	expect(toggleAll(["a"], ["b", "c", "a"], true)).toEqual(["a", "b", "c"]);
	expect(toggleAll(["a", "b", "x"], ["a", "b"], false)).toEqual(["x"]);
	expect(toggleOne(["a"], "b", true)).toEqual(["a", "b"]);
	expect(toggleOne(["a"], "a", true)).toEqual(["a"]);
	expect(toggleOne(["a", "b"], "a", false)).toEqual(["b"]);
});
