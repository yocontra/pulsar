import "./results.css";
import { MailXIcon } from "lucide-react";
import { useId } from "react";
import {
	EmptyState,
	ErrorState,
	LoadingRows,
	PageHeader,
	StatusBadge,
	timeText,
} from "../../ds/index.ts";
import { num, plural } from "../../lib/format.ts";
import type { PageProps } from "../../lib/registry.tsx";
import { hrefFor, navigate } from "../../lib/router.ts";
import { toggleAll, toggleOne } from "./summary.ts";
import { rowStatus, useAudience } from "./useAudience.ts";

const DETAIL_CLS =
	"w-full min-w-0 max-w-[46rem] m-auto pb-[var(--ds-gutter)] [overflow-wrap:anywhere]";

/** What both shells show while the results are loading, gone or failed. */
export function Unready({
	gone,
	error,
	onRetry,
}: {
	gone: boolean;
	error: unknown;
	onRetry: () => unknown;
}) {
	if (!error) return <LoadingRows rows={4} label="Loading results" />;
	return gone ? (
		<EmptyState
			icon={<MailXIcon />}
			text="This message is no longer available. It was removed, or the link is wrong."
			action={{
				label: "New message",
				href: hrefFor({ view: "broadcast", selector: "*" }),
			}}
		/>
	) : (
		<ErrorState what="load the results" error={error} onRetry={onRetry} />
	);
}

export function Audience({ id }: { id: string }) {
	const heading = useId();
	const { live, older, selected, saveSelection, setFilter, gone, view } =
		useAudience(id);
	if (!view)
		return (
			<div className={DETAIL_CLS}>
				<Unready
					gone={gone}
					error={live.error}
					onRetry={() => live.refetch()}
				/>
			</div>
		);
	const { visible, visibleIds, more, filter } = view;
	const allShown =
		visibleIds.length > 0 && visibleIds.every((x) => selected.includes(x));
	const sentAt = timeText(view.message.createdAt);
	return (
		<div className={`broadcast-report ${DETAIL_CLS}`}>
			<blockquote className="br-quote">{view.message.body}</blockquote>
			{sentAt && <p className="br-sent">Sent {sentAt}</p>}
			<h2 id={heading}>{plural(view.total, "agent")}</h2>
			{view.total > 0 && (
				<div className="br-filter" role="radiogroup" aria-label="Show">
					{view.options.map((o) => (
						<button
							key={o.value}
							type="button"
							role="radio"
							aria-checked={o.value === filter}
							className="br-chip"
							onClick={() => setFilter(o.value)}
						>
							{o.label} <span className="ds-num">{num(o.count)}</span>
						</button>
					))}
				</div>
			)}
			<p className="br-count" role="status">
				{more
					? `Showing ${num(view.loaded.length)} of ${num(view.total)}.`
					: ""}
			</p>
			{filter !== "all" && !visible.length && (
				<p className="ds-muted">
					No agents with this status in the agents shown.
				</p>
			)}
			{visible.length > 0 && (
				<div className="br-card">
					{visible.length > 1 && (
						<label className="br-all">
							<input
								type="checkbox"
								checked={allShown}
								onChange={(e) =>
									saveSelection(
										toggleAll(selected, visibleIds, e.target.checked),
									)
								}
							/>
							Select all shown
						</label>
					)}
					<ul className="br-list" aria-labelledby={heading}>
						{visible.map((row) => {
							const status = rowStatus(row);
							return (
								<li key={row.agentId}>
									<label className="br-row">
										<input
											type="checkbox"
											checked={selected.includes(row.agentId)}
											onChange={(e) =>
												saveSelection(
													toggleOne(selected, row.agentId, e.target.checked),
												)
											}
										/>
										<span className="br-person">
											<span className="br-who">
												<strong>{row.agentName}</strong>
												<small>{row.machine}</small>
											</span>
											<StatusBadge state={status.tone} className="br-state">
												{status.word}
											</StatusBadge>
											{status.why && !row.reply && (
												<small className="br-why">{status.why}</small>
											)}
											{row.reply && (
												<span className="br-reply">{row.reply}</span>
											)}
										</span>
									</label>
								</li>
							);
						})}
					</ul>
				</div>
			)}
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
