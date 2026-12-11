import { useInfiniteQuery } from "@tanstack/react-query";
import { useId, useState } from "react";
import { receiptLabel } from "../../../../src/receipt-label.ts";
import { ApiError, api } from "../../api/client.ts";
import { queryClient, useReceipts } from "../../data/hooks.ts";
import { RECEIPT_WORDS } from "../../lib/format.ts";
import type { PageProps } from "../../lib/registry.tsx";
import { navigate } from "../../lib/router.ts";

const DETAIL_CLS =
	"max-w-[46rem] m-auto pb-[var(--ds-gutter)] [overflow-wrap:anywhere] [.ion-page_&]:p-[var(--ds-gutter)]";

export function Audience({ id }: { id: string }) {
	const live = useReceipts(id);
	const heading = useId();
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
	const selectionKey = `pulsar.broadcast.selection:${id}`;
	const [selected, setSelected] = useState<string[]>(() => {
		try {
			const saved: unknown = JSON.parse(
				sessionStorage.getItem(selectionKey) ?? "[]",
			);
			if (Array.isArray(saved))
				return saved.filter((id): id is string => typeof id === "string");
		} catch {}
		return [];
	});
	const saveSelection = (next: string[]) => {
		setSelected(next);
		try {
			if (next.length)
				sessionStorage.setItem(selectionKey, JSON.stringify(next));
			else sessionStorage.removeItem(selectionKey);
		} catch {}
	};
	if (!live.data)
		return live.error ? (
			<div className={DETAIL_CLS}>
				<p role="alert">
					{live.error instanceof ApiError && live.error.code === "not_found"
						? "This broadcast is unavailable."
						: "Couldn’t load broadcast results."}
				</p>
				<button
					type="button"
					className="d-btn"
					onClick={() => void live.refetch()}
				>
					Retry loading receipts
				</button>
			</div>
		) : (
			<p className={DETAIL_CLS} role="status">
				Loading receipts…
			</p>
		);
	const rows = new Map(live.data.items.map((row) => [row.agentId, row]));
	for (const page of older.data?.pages ?? [])
		for (const row of page.items)
			if (!rows.has(row.agentId)) rows.set(row.agentId, row);
	return (
		<div className={DETAIL_CLS}>
			<blockquote className="m-0 mb-6 px-4 py-3 rounded-r-[var(--ds-radius-md)] border-s-[3px] border-[var(--ds-accent)] bg-muted whitespace-pre-wrap">
				{live.data.message.body}
			</blockquote>
			<h2 id={heading}>Recipients · {live.data.total}</h2>
			<ul className="list-none m-0 mb-3 p-0" aria-labelledby={heading}>
				{Array.from(rows.values(), (row) => (
					<li key={row.agentId}>
						<label className="flex items-baseline gap-3 min-h-[44px] py-[0.65rem] border-b border-border">
							<input
								className="flex-none"
								type="checkbox"
								checked={selected.includes(row.agentId)}
								onChange={(e) =>
									saveSelection(
										e.target.checked
											? [...selected, row.agentId]
											: selected.filter((x) => x !== row.agentId),
									)
								}
							/>
							<span className="block">
								<strong>{row.agentName}</strong>
								<small className="block text-[var(--ds-text-2)]">
									{row.machine} ·{" "}
									{receiptLabel(row) === "unconfirmed"
										? "Delivery unknown"
										: RECEIPT_WORDS[row.state]}
								</small>
								{row.reply && <span className="block">{row.reply}</span>}
							</span>
						</label>
					</li>
				))}
			</ul>
			{older.isError && <p role="alert">Couldn’t load more recipients.</p>}
			{(older.data ? older.hasNextPage : live.data.nextCursor) && (
				<button
					type="button"
					className="d-btn"
					disabled={older.isFetching}
					onClick={() => void older.fetchNextPage()}
				>
					{older.isFetchingNextPage
						? "Loading more recipients…"
						: older.isError
							? "Retry more recipients"
							: "Load more recipients"}
				</button>
			)}
			{selected.length > 0 && (
				<footer className="sticky bottom-0 flex flex-wrap gap-2 py-[0.65rem] border-t border-[var(--ds-border-subtle)] bg-background [&_.d-btn]:min-h-[44px]">
					<button
						type="button"
						className="d-btn"
						onClick={() => saveSelection([])}
					>
						Clear selection
					</button>
					<button
						type="button"
						className="d-btn primary"
						onClick={() => navigate({ view: "ids", ids: selected })}
					>
						Write follow-up to {selected.length}
					</button>
				</footer>
			)}
		</div>
	);
}
export default function Results({ arg }: PageProps) {
	return (
		<main className="overflow-auto px-[var(--ds-gutter)]">
			<h1 className="max-w-[46rem] my-[var(--ds-gutter)] mx-auto">
				Broadcast results
			</h1>
			<Audience key={arg} id={arg} />
		</main>
	);
}
