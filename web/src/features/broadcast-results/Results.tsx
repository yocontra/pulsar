import "./results.css";
import { useInfiniteQuery } from "@tanstack/react-query";
import { MailXIcon } from "lucide-react";
import { useId, useState } from "react";
import { receiptLabel } from "../../../../src/receipt-label.ts";
import { ApiError, api } from "../../api/client.ts";
import type { ReceiptState } from "../../api/types.ts";
import { queryClient, useReceipts } from "../../data/hooks.ts";
import {
	EmptyState,
	ErrorState,
	LoadingRows,
	PageHeader,
	SegmentedControl,
	timeText,
} from "../../ds/index.ts";
import { num, plural, RECEIPT_WORDS } from "../../lib/format.ts";
import type { PageProps } from "../../lib/registry.tsx";
import { hrefFor, navigate } from "../../lib/router.ts";

const SUMMARY_ORDER: ReceiptState[] = [
	"replied",
	"done",
	"acked",
	"read",
	"delivered",
	"sent",
	"queued",
	"held",
	"refused",
	"nacked",
	"failed",
	"unknown",
];
// The state word alone does not say why a message did not arrive.
const STATE_WHY: Partial<Record<ReceiptState, string>> = {
	queued: "Waits until the agent is online again.",
	held: "Kept in the agent's inbox until the agent accepts messages.",
	refused: "The agent does not accept messages like this one.",
	failed: "The message did not arrive.",
	unknown: "Pulsar could not confirm that the message arrived.",
};
type Show = "all" | "replies";

const DETAIL_CLS =
	"w-full min-w-0 max-w-[46rem] m-auto pb-[var(--ds-gutter)] [overflow-wrap:anywhere] [.ion-page_&]:p-[var(--ds-gutter)]";

export function Audience({ id }: { id: string }) {
	const live = useReceipts(id);
	const heading = useId();
	const [show, setShow] = useState<Show>("all");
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
	if (!live.data) {
		if (!live.error)
			return (
				<div className={DETAIL_CLS}>
					<LoadingRows rows={4} label="Loading results" />
				</div>
			);
		// A message that is gone stays gone: no retry, a next step instead.
		const gone =
			live.error instanceof ApiError &&
			(live.error.code === "not_found" || live.error.status === 404);
		return (
			<div className={DETAIL_CLS}>
				{gone ? (
					<EmptyState
						icon={<MailXIcon />}
						text="This message is no longer available. It was removed, or the link is wrong."
						action={{
							label: "New message",
							href: hrefFor({ view: "broadcast", selector: "*" }),
						}}
					/>
				) : (
					<ErrorState
						what="load the results"
						error={live.error}
						onRetry={() => live.refetch()}
					/>
				)}
			</div>
		);
	}
	const rows = new Map(live.data.items.map((row) => [row.agentId, row]));
	for (const page of older.data?.pages ?? [])
		for (const row of page.items)
			if (!rows.has(row.agentId)) rows.set(row.agentId, row);
	const loaded = Array.from(rows.values());
	const replies = loaded.filter((row) => row.reply);
	const visible = show === "replies" ? replies : loaded;
	const visibleIds = visible.map((row) => row.agentId);
	const allShown =
		visibleIds.length > 0 && visibleIds.every((x) => selected.includes(x));
	const totals = live.data.totals ?? {};
	const summary = SUMMARY_ORDER.filter((k) => totals[k]);
	const sentAt = timeText(live.data.message.createdAt);
	const more = older.data ? older.hasNextPage : !!live.data.nextCursor;
	return (
		<div className={`broadcast-report ${DETAIL_CLS}`}>
			<blockquote className="br-quote">{live.data.message.body}</blockquote>
			{sentAt && <p className="br-sent">Sent {sentAt}</p>}
			<div className="br-title">
				<h2 id={heading}>{plural(live.data.total, "agent")}</h2>
				<SegmentedControl
					label="Show"
					value={show}
					onChange={setShow}
					options={[
						{ value: "all", label: "All" },
						{ value: "replies", label: "Replies", count: replies.length },
					]}
				/>
			</div>
			{summary.length > 0 && (
				<ul className="br-summary" aria-label="Delivery">
					{summary.map((k) => (
						<li key={k} title={STATE_WHY[k]}>
							<span className="ds-num">{num(totals[k] ?? 0)}</span>{" "}
							{RECEIPT_WORDS[k].toLowerCase()}
						</li>
					))}
				</ul>
			)}
			<p className="br-count" role="status">
				{more
					? `Showing ${num(loaded.length)} of ${num(live.data.total)}.`
					: ""}
			</p>
			{show === "replies" && !replies.length && (
				<p className="ds-muted">
					{more ? "No replies in the agents shown." : "No replies yet."}
				</p>
			)}
			{visible.length > 1 && (
				<label className="br-all">
					<input
						type="checkbox"
						checked={allShown}
						onChange={(e) =>
							saveSelection(
								e.target.checked
									? [...new Set([...selected, ...visibleIds])]
									: selected.filter((x) => !visibleIds.includes(x)),
							)
						}
					/>
					Select all shown
				</label>
			)}
			<ul className="br-list" aria-labelledby={heading}>
				{visible.map((row) => {
					const label = receiptLabel(row);
					const why =
						STATE_WHY[label === "unconfirmed" ? "unknown" : row.state];
					return (
						<li key={row.agentId}>
							<label className="br-row">
								<input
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
								<span className="br-person">
									<span className="br-who">
										<strong>{row.agentName}</strong>
										<small>{row.machine}</small>
									</span>
									<small className="br-state" data-state={label}>
										{label === "unconfirmed"
											? "Delivery unknown"
											: RECEIPT_WORDS[row.state]}
									</small>
									{why && !row.reply && <small className="br-why">{why}</small>}
									{row.reply && <span className="br-reply">{row.reply}</span>}
								</span>
							</label>
						</li>
					);
				})}
			</ul>
			{older.isError && (
				<ErrorState
					inline
					what="load more agents"
					error={older.error}
					onRetry={() => older.fetchNextPage()}
				/>
			)}
			{more && !older.isError && (
				<button
					type="button"
					className="ds-btn"
					disabled={older.isFetching}
					onClick={() => void older.fetchNextPage()}
				>
					{older.isFetchingNextPage ? "Loading…" : "Load more"}
				</button>
			)}
			{selected.length > 0 && (
				<footer className="br-foot">
					<button
						type="button"
						className="ds-btn"
						onClick={() => saveSelection([])}
					>
						Clear selection
					</button>
					<button
						type="button"
						className="ds-btn is-primary"
						onClick={() => navigate({ view: "ids", ids: selected })}
					>
						Write follow-up to {num(selected.length)}
					</button>
				</footer>
			)}
		</div>
	);
}
export default function Results({ arg }: PageProps) {
	return (
		<main className="br-page">
			<PageHeader
				title="Message results"
				onBack={() => navigate({ view: "home" })}
				backLabel="Back to Agents"
			/>
			<div className="br-scroll">
				<Audience key={arg} id={arg} />
			</div>
		</main>
	);
}
