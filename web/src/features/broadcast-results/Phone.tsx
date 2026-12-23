import "./results.css";
import { CheckIcon } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { AgentAvatar, ErrorState, timeText } from "../../ds/index.ts";
import { num, plural } from "../../lib/format.ts";
import type { PageProps } from "../../lib/registry.tsx";
import { navigate } from "../../lib/router.ts";
import { GroupedList, ListItem } from "../../mobile-ui/GroupedList.tsx";
import { IonButton } from "../../mobile-ui/ionic.ts";
import { PageShell } from "../../mobile-ui/PageShell.tsx";
import { PhoneSegmented } from "../../mobile-ui/SegmentedControl.tsx";
import { Unready } from "./Results.tsx";
import {
	BUCKET_LABEL,
	BUCKETS,
	bucketOf,
	type Filter,
	toggleOne,
} from "./summary.ts";
import { rowStatus, useAudience } from "./useAudience.ts";

function Report({ id, arg }: { id: string; arg: string }) {
	const { live, older, selected, saveSelection, setFilter, gone, view } =
		useAudience(id);
	// A selection kept from before a reload opens in Select mode.
	const [selecting, setSelecting] = useState(selected.length > 0);
	const sentinel = useRef<HTMLDivElement>(null);
	const more = !!view?.more;
	const count = view?.loaded.length ?? 0;
	const { isFetching, isError, fetchNextPage } = older;
	// A new observer after each page: one that stays in view does not fire again.
	useEffect(() => {
		const el = sentinel.current;
		if (!el || !more || isFetching || isError) return;
		if (typeof IntersectionObserver === "undefined") return;
		const io = new IntersectionObserver((entries) => {
			if (entries.some((e) => e.isIntersecting)) void fetchNextPage();
		});
		io.observe(el);
		return () => io.disconnect();
	}, [more, isFetching, isError, fetchNextPage, count]);

	const followUp = (ids: string[]) => navigate({ view: "ids", ids });
	let dock: React.ReactNode = null;
	if (view && view.loaded.length > 0) {
		const replied = view.loaded
			.filter((row) => bucketOf(row.state) === "replied")
			.map((row) => row.agentId);
		const all = view.loaded.map((row) => row.agentId);
		const target = replied.length ? replied : all;
		const label = selected.length
			? `Write follow-up to ${num(selected.length)}`
			: replied.length
				? view.more
					? `Follow up with ${num(replied.length)} who replied`
					: "Follow up with all who replied"
				: view.more
					? `Write follow-up to ${num(all.length)} shown`
					: "Write follow-up to all";
		dock = (
			<div className="br-dock">
				<button
					type="button"
					className="ds-btn is-primary"
					onClick={() => followUp(selected.length ? selected : target)}
				>
					{label}
				</button>
			</div>
		);
	}
	const sentAt = view ? timeText(view.message.createdAt) : "";
	// The phone filter has room for three choices; the summary line has all groups.
	const segments: { value: Filter; label: string }[] = [
		{ value: "all", label: "All" },
		{ value: "replied", label: BUCKET_LABEL.replied },
	];
	if (view?.counts.failed || view?.filter === "failed")
		segments.push({ value: "failed", label: BUCKET_LABEL.failed });
	const summary = view
		? BUCKETS.filter((b) => view.counts[b] > 0)
				.map((b) => `${BUCKET_LABEL[b]} ${num(view.counts[b])}`)
				.join(" · ")
		: "";
	return (
		<PageShell
			title="Message results"
			large={false}
			route={{ view: "page", name: "broadcast-results", arg }}
			end={
				view && view.loaded.length > 0 ? (
					<IonButton
						onClick={() => {
							if (selecting) saveSelection([]);
							setSelecting(!selecting);
						}}
					>
						{selecting ? "Cancel" : "Select"}
					</IonButton>
				) : undefined
			}
			footer={dock}
		>
			{!view ? (
				<div className="br-phone br-phone-pad">
					<Unready
						gone={gone}
						error={live.error}
						onRetry={() => live.refetch()}
					/>
				</div>
			) : (
				<div className="broadcast-report br-phone">
					<blockquote className="br-quote">{view.message.body}</blockquote>
					{sentAt && <p className="br-sent">Sent {sentAt}</p>}
					{view.total > 0 && (
						<PhoneSegmented
							label="Show"
							value={view.filter}
							options={segments}
							onChange={setFilter}
						/>
					)}
					{summary && <p className="br-phone-summary">{summary}</p>}
					{!view.visible.length && (
						<p className="br-phone-note">
							{view.filter === "all"
								? "This message went to no agents."
								: view.more
									? "No agents with this status in the agents shown."
									: view.filter === "replied"
										? "No replies yet."
										: "No agents with this status."}
						</p>
					)}
					{view.visible.length > 0 && (
						<GroupedList
							title={plural(view.total, "agent")}
							className="br-phone-list"
							footer={
								view.more
									? `Showing ${num(view.loaded.length)} of ${num(view.total)}.`
									: undefined
							}
						>
							{view.visible.map((row) => {
								const status = rowStatus(row);
								const on = selected.includes(row.agentId);
								return (
									<ListItem
										key={row.agentId}
										link
										linkComponent="button"
										chevron={!selecting}
										contentClassName="p-li-button"
										titleWrapClassName="p-li-wrap"
										media={
											<span className="br-phone-media">
												{selecting && (
													<span
														className="br-check"
														data-on={on}
														aria-hidden="true"
													>
														{on && <CheckIcon />}
													</span>
												)}
												<AgentAvatar harness={row.harness} size="sm" />
											</span>
										}
										title={row.agentName}
										after={
											<span className="br-phone-state" data-tone={status.tone}>
												{status.word}
											</span>
										}
										subtitle={row.machine}
										text={row.reply || status.why}
										linkProps={
											selecting
												? {
														type: "button",
														role: "checkbox",
														"aria-checked": on,
														onClick: () =>
															saveSelection(
																toggleOne(selected, row.agentId, !on),
															),
													}
												: {
														type: "button",
														onClick: () =>
															navigate({ view: "agent", id: row.agentId }),
													}
										}
									/>
								);
							})}
						</GroupedList>
					)}
					{isError && (
						<ErrorState
							inline
							what="load more agents"
							error={older.error}
							onRetry={() => fetchNextPage()}
						/>
					)}
					{more && !isError && (
						<div ref={sentinel} className="br-phone-more">
							<button
								type="button"
								className="ds-btn"
								disabled={isFetching}
								onClick={() => void fetchNextPage()}
							>
								{older.isFetchingNextPage ? "Loading…" : "Load more"}
							</button>
						</div>
					)}
				</div>
			)}
		</PageShell>
	);
}

export default function Phone({ arg }: PageProps) {
	return <Report key={arg} id={arg} arg={arg} />;
}
