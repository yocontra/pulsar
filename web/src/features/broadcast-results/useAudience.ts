import { useInfiniteQuery } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { receiptLabel } from "../../../../src/receipt-label.ts";
import { ApiError, api } from "../../api/client.ts";
import type { ReceiptRow, ReceiptState } from "../../api/types.ts";
import {
	readJsonStorage,
	removeStorage,
	sessionStore,
	writeJsonStorage,
} from "../../base/storage.ts";
import { queryClient, useReceipts } from "../../data/hooks.ts";
import { RECEIPT_WORDS } from "../../lib/format.ts";
import {
	BUCKET_TONE,
	bucketCounts,
	bucketOf,
	type Filter,
	filterOptions,
	filterRows,
} from "./summary.ts";

// The state word alone does not say why a message did not arrive.
const STATE_WHY: Partial<Record<ReceiptState, string>> = {
	queued: "Waits until the agent is online again.",
	held: "Kept in the agent's inbox until the agent accepts messages.",
	refused: "The agent does not accept messages like this one.",
	failed: "The message did not arrive.",
	unknown: "Pulsar could not confirm that the message arrived.",
};

/** The status word, its `StatusBadge` tone and the reason line of one row. */
export function rowStatus(row: ReceiptRow) {
	const unconfirmed = receiptLabel(row) === "unconfirmed";
	return {
		word: unconfirmed
			? "Delivery unknown"
			: (RECEIPT_WORDS[row.state] ?? "Delivery unknown"),
		tone: unconfirmed ? ("unknown" as const) : BUCKET_TONE[bucketOf(row.state)],
		why: STATE_WHY[unconfirmed ? "unknown" : row.state],
	};
}

function readSelection(key: string): string[] {
	const saved = readJsonStorage<unknown>(key, [], sessionStore());
	return Array.isArray(saved)
		? saved.filter((id): id is string => typeof id === "string")
		: [];
}

/** Data, status filter and selection of one sent message, for both shells. */
export function useAudience(id: string) {
	const live = useReceipts(id);
	const [filter, setFilter] = useState<Filter>("all");
	const older = useInfiniteQuery(
		{
			queryKey: ["broadcast-recipients", id, live.data?.nextCursor],
			initialPageParam: live.data?.nextCursor ?? "",
			queryFn: ({ pageParam }) => api.receipts(id, pageParam),
			getNextPageParam: (page) => page.nextCursor ?? undefined,
			enabled: false,
		},
		queryClient,
	);
	// Only the first page is live: read the loaded later pages again when a
	// recipient changes state.
	const totals = JSON.stringify(live.data?.totals);
	const seen = useRef(totals);
	const { data: pages, isFetching, refetch } = older;
	useEffect(() => {
		if (!pages) seen.current = totals;
		if (isFetching || seen.current === totals) return;
		const timer = setTimeout(() => {
			seen.current = totals;
			void refetch();
		}, 1000);
		return () => clearTimeout(timer);
	}, [totals, pages, isFetching, refetch]);
	const selectionKey = `pulsar.broadcast.selection:${id}`;
	const [selected, setSelected] = useState(() => readSelection(selectionKey));
	const saveSelection = (next: string[]) => {
		setSelected(next);
		if (next.length) writeJsonStorage(selectionKey, next, sessionStore());
		else removeStorage(selectionKey, sessionStore());
	};
	const base = { live, older, selected, saveSelection, setFilter };
	if (!live.data) {
		// A message that is gone stays gone: no retry, a next step instead.
		const gone =
			live.error instanceof ApiError &&
			(live.error.code === "not_found" || live.error.status === 404);
		return { ...base, gone, view: null };
	}
	const rows = new Map(live.data.items.map((row) => [row.agentId, row]));
	for (const page of older.data?.pages ?? [])
		for (const row of page.items)
			if (!rows.has(row.agentId)) rows.set(row.agentId, row);
	const loaded = Array.from(rows.values());
	const byState = live.data.totals ?? {};
	const counts = bucketCounts(byState);
	const visible = filterRows(loaded, filter);
	return {
		...base,
		gone: false,
		view: {
			message: live.data.message,
			total: live.data.total,
			loaded,
			counts,
			options: filterOptions(byState, live.data.total, filter),
			filter,
			visible,
			visibleIds: visible.map((row) => row.agentId),
			more: older.data ? older.hasNextPage : !!live.data.nextCursor,
		},
	};
}
