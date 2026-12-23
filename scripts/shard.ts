import { readFileSync } from "node:fs";
import { join } from "node:path";

const TIMES = join(import.meta.dir, "../.github/test-times.json");

/** Measured CI times in ms by test key. `bun scripts/ci-times.ts` writes them. */
export function ciTimes(): Record<string, number> {
	return JSON.parse(readFileSync(TIMES, "utf8"));
}

/** Parses "2/4" as shard 2 of 4. */
export function parseShard(value: string): { index: number; total: number } {
	const m = value.match(/^(\d+)\/(\d+)$/);
	const [index, total] = [Number(m?.[1]), Number(m?.[2])];
	if (!m || index < 1 || index > total)
		throw new Error(`invalid shard "${value}", expected for example 2/4`);
	return { index, total };
}

/**
 * Splits items into `total` groups of about equal time: the longest item goes
 * first, each to the group with the least time. The result depends only on the
 * input, so every CI job computes the same split. Items without a time count
 * as the average.
 */
export function split<T>(
	items: readonly T[],
	total: number,
	key: (item: T) => string,
	times: Record<string, number>,
): T[][] {
	const known = items.map((i) => times[key(i)]).filter((t) => t !== undefined);
	const average = known.length
		? known.reduce((a, b) => a + b, 0) / known.length
		: 1;
	const weighted = items
		.map((item) => ({ item, id: key(item), ms: times[key(item)] ?? average }))
		.sort((a, b) => b.ms - a.ms || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
	const groups = Array.from({ length: total }, () => ({
		ms: 0,
		items: [] as T[],
	}));
	for (const { item, ms } of weighted) {
		const least = groups.reduce((a, b) => (b.ms < a.ms ? b : a));
		least.items.push(item);
		least.ms += ms;
	}
	return groups.map((g) => g.items);
}
