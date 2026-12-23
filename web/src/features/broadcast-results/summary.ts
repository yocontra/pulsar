import type { ReceiptState } from "../../api/types.ts";

export type Bucket =
	| "replied"
	| "read"
	| "delivered"
	| "waiting"
	| "failed"
	| "unknown";
export type Filter = "all" | Bucket;

// Every status the server can send belongs to one group, so the counts add up
// to the number of agents.
export const BUCKET_OF: Record<ReceiptState, Bucket> = {
	replied: "replied",
	acked: "replied",
	done: "replied",
	read: "read",
	delivered: "delivered",
	sent: "delivered",
	queued: "waiting",
	held: "waiting",
	failed: "failed",
	refused: "failed",
	nacked: "failed",
	expired: "failed",
	dead: "failed",
	withdrawn: "failed",
	unknown: "unknown",
};

export const BUCKETS: readonly Bucket[] = [
	"replied",
	"read",
	"delivered",
	"waiting",
	"failed",
	"unknown",
];

export const BUCKET_LABEL: Record<Bucket, string> = {
	replied: "Replied",
	read: "Read",
	delivered: "Delivered",
	waiting: "Waiting",
	failed: "Failed",
	unknown: "Unknown",
};

/** The `StatusBadge` tone of a group. Amber ("needs-you") is never used. */
export const BUCKET_TONE: Record<
	Bucket,
	"done" | "idle" | "offline" | "failed" | "unknown"
> = {
	replied: "done",
	read: "idle",
	delivered: "idle",
	waiting: "offline",
	failed: "failed",
	unknown: "unknown",
};

export const bucketOf = (state: string): Bucket =>
	BUCKET_OF[state as ReceiptState] ?? "unknown";

/** Counts by group for the whole message, from the server's totals by status. */
export function bucketCounts(
	totals: Partial<Record<string, number>>,
): Record<Bucket, number> {
	const out: Record<Bucket, number> = {
		replied: 0,
		read: 0,
		delivered: 0,
		waiting: 0,
		failed: 0,
		unknown: 0,
	};
	for (const [state, n] of Object.entries(totals))
		out[bucketOf(state)] += n ?? 0;
	return out;
}

/** "All" first, then each group that has an agent or is the current filter. */
export function filterOptions(
	totals: Partial<Record<string, number>>,
	total: number,
	current: Filter = "all",
): { value: Filter; label: string; count: number }[] {
	const counts = bucketCounts(totals);
	return [
		{ value: "all", label: "All", count: total },
		...BUCKETS.filter((b) => counts[b] > 0 || b === current).map((b) => ({
			value: b,
			label: BUCKET_LABEL[b],
			count: counts[b],
		})),
	];
}

export function filterRows<T extends { state: string }>(
	rows: readonly T[],
	filter: Filter,
): T[] {
	return filter === "all"
		? [...rows]
		: rows.filter((row) => bucketOf(row.state) === filter);
}

/** Adds or removes every shown row, and keeps the rest of the selection. */
export function toggleAll(
	selected: readonly string[],
	shown: readonly string[],
	on: boolean,
): string[] {
	return on
		? [...new Set([...selected, ...shown])]
		: selected.filter((id) => !shown.includes(id));
}

export function toggleOne(
	selected: readonly string[],
	id: string,
	on: boolean,
): string[] {
	return on
		? selected.includes(id)
			? [...selected]
			: [...selected, id]
		: selected.filter((x) => x !== id);
}
