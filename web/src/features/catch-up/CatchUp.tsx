import {
	CheckCheckIcon,
	CheckIcon,
	ChevronRightIcon,
	CircleCheckIcon,
	FileDiffIcon,
	FolderIcon,
} from "lucide-react";
import { useLayoutEffect, useRef, useState } from "react";
import { request } from "../../api/client.ts";
import type { AttentionItem, CatchUpItem } from "../../api/types.ts";
import { attentionAction } from "../../approval/attention.ts";
import { openAttention } from "../../approval/focus.ts";
import { useLive } from "../../data/hooks.ts";
import { AgentAvatar } from "../../ds/index.ts";
import { age, num } from "../../lib/format.ts";
import type { PageProps } from "../../lib/registry.tsx";
import { navigate, route } from "../../lib/router.ts";
import { observer } from "../../lib/signals.ts";
import {
	catchUpRoute,
	openResult,
	openReview,
	saveRead,
} from "./navigation.ts";
import { TurnReview } from "./TurnReview.tsx";

type FilterMode = "all" | "diffs" | "failed";

function groupResults(items: CatchUpItem[]) {
	const groups = new Map<string, CatchUpItem[]>();
	for (const item of items) {
		const project = item.project || "No project";
		const group = groups.get(project);
		if (group) group.push(item);
		else groups.set(project, [item]);
	}
	return groups;
}

function scrollFrame(row: HTMLElement) {
	return row.closest("ion-content") ?? row.closest(".d-scroll");
}

function remember(row: HTMLElement) {
	const frame = scrollFrame(row);
	if (!frame) return;
	history.replaceState(
		{
			...history.state,
			catchUpPosition: {
				id: row.dataset.conversation,
				at: row.dataset.result,
				top:
					row.getBoundingClientRect().top - frame.getBoundingClientRect().top,
			},
		},
		"",
	);
}

export const Feed = observer(function Feed({
	showHeader = false,
}: {
	showHeader?: boolean;
}) {
	const query = useLive({
		queryKey: ["catch-up"],
		queryFn: () =>
			request<{
				items: CatchUpItem[];
				requests: AttentionItem[];
				loading?: boolean;
				coverage?: { recovering: number; unavailable: string[] };
			}>("/catch-up"),
		poll: 5000,
	});
	const [retryItem, setRetryItem] = useState<CatchUpItem>();
	const [bulkBusy, setBulkBusy] = useState(false);
	const [filterMode, setFilterMode] = useState<FilterMode>("all");
	const [projectFilter, setProjectFilter] = useState<string | null>(null);

	async function mark(item: CatchUpItem) {
		try {
			await saveRead(item);
			setRetryItem(undefined);
			await query.refetch();
		} catch {
			setRetryItem(item);
		}
	}

	async function markBatch(items: CatchUpItem[]) {
		if (!items.length || bulkBusy) return;
		setBulkBusy(true);
		try {
			const settled = await Promise.allSettled(items.map(saveRead));
			const failedIndex = settled.findIndex((r) => r.status === "rejected");
			setRetryItem(failedIndex >= 0 ? items[failedIndex] : undefined);
			await query.refetch();
		} finally {
			setBulkBusy(false);
		}
	}

	const data = query.data;
	const root = useRef<HTMLElement>(null);
	const current = route.value;
	const visible =
		current.view === "page" &&
		current.name === catchUpRoute.name &&
		!current.arg;

	useLayoutEffect(() => {
		const position = history.state?.catchUpPosition;
		if (!visible || !data || !position || !root.current) return;
		const section = root.current;
		const frameElement = scrollFrame(section);
		if (!frameElement) return;
		const restore = async () => {
			const phone = section.closest("ion-content");
			const scroll = phone ? await phone.getScrollElement() : frameElement;
			if (
				!scroll ||
				!section.isConnected ||
				history.state?.catchUpPosition?.at !== position.at
			)
				return;
			const rows = [
				...section.querySelectorAll<HTMLElement>("[data-conversation]"),
			];
			const row =
				rows.find((el) => el.dataset.conversation === position.id) ??
				rows.find((el) => Number(el.dataset.result) <= Number(position.at)) ??
				rows.at(-1);
			if (row) {
				scroll.scrollTop +=
					row.getBoundingClientRect().top -
					frameElement.getBoundingClientRect().top -
					position.top;
				row.querySelector("button")?.focus({ preventScroll: true });
			}
			history.replaceState({ ...history.state, catchUpPosition: null }, "");
		};
		const frame = requestAnimationFrame(() => void restore());
		return () => cancelAnimationFrame(frame);
	}, [visible, data]);

	const allItems = data?.items ?? [];
	const allGroups = groupResults(allItems);
	const diffCount = allItems.filter((item) => item.files > 0).length;
	const failedCount = allItems.filter((item) => item.failed).length;
	const activeMode: FilterMode =
		(filterMode === "diffs" && diffCount === 0) ||
		(filterMode === "failed" && failedCount === 0)
			? "all"
			: filterMode;
	const activeProject =
		projectFilter && allGroups.has(projectFilter) ? projectFilter : null;

	const filteredItems = allItems.filter((item) => {
		const proj = item.project || "No project";
		if (activeProject && proj !== activeProject) return false;
		if (activeMode === "diffs") return item.files > 0;
		if (activeMode === "failed") return !!item.failed;
		return true;
	});
	const visibleGroups = [...groupResults(filteredItems)];
	const sortedProjects = [...allGroups.entries()].sort(
		(a, b) => b[1].length - a[1].length,
	);
	const topProjects = sortedProjects.slice(0, 5);
	const hasMoreProjects = sortedProjects.length > topProjects.length;
	const requestCount = data?.requests.length ?? 0;
	const visibleRequests = data?.requests.slice(0, 2) ?? [];

	return (
		<section ref={root} className="d-page catch-up">
			{showHeader && (
				<header className="d-page-head d-deck-hero cu-hero">
					<div className="d-deck-hero-id">
						<p className="d-kicker">Triage queue</p>
						<h1 className="d-title">Catch up</h1>
						{data && (
							<p className="d-subtitle">
								{requestCount === 0 && allItems.length === 0
									? "Everything reviewed across your agents."
									: [
											requestCount > 0
												? `${num(requestCount)} ${requestCount === 1 ? "request" : "requests"} waiting`
												: null,
											allItems.length > 0
												? `${num(allItems.length)} unread ${allItems.length === 1 ? "turn" : "turns"}`
												: null,
										]
											.filter(Boolean)
											.join(" · ")}
							</p>
						)}
					</div>
				</header>
			)}

			{(query.isError || retryItem) && (
				<div className="ds-banner error cu-banner" role="alert">
					<span>
						{retryItem
							? "Couldn’t save your read position."
							: "Couldn’t load updates."}{" "}
						<button
							type="button"
							className="link"
							onClick={() => {
								if (retryItem) void mark(retryItem);
								else void query.refetch();
							}}
						>
							Retry
						</button>
					</span>
				</div>
			)}

			{query.isPending && (
				<p className="cu-status" role="status">
					Loading updates…
				</p>
			)}

			{data && (
				<>
					{data.requests.length > 0 && (
						<section className="cu-section" aria-label="Needs you">
							<div className="d-block-head cu-section-head">
								<div className="cu-head-group">
									<span className="d-head-dot is-needs" aria-hidden="true" />
									<h2>Needs you</h2>
									<span className="cu-count">{num(data.requests.length)}</span>
								</div>
								{data.requests.length > visibleRequests.length && (
									<button
										type="button"
										className="d-btn sm ghost cu-mark-all"
										onClick={() => navigate({ view: "needs" })}
									>
										View all {num(data.requests.length)}
										<ChevronRightIcon aria-hidden="true" />
									</button>
								)}
							</div>
							<ul className="d-card cu-card">
								{visibleRequests.map((r) => (
									<li key={r.id}>
										<button
											className="d-card-row"
											type="button"
											onClick={() => void openAttention(r)}
										>
											<AgentAvatar harness={r.agent.harness} size="list" />
											<span className="d-card-text">
												<span className="d-card-title">{r.title}</span>
												<span className="d-card-sub">
													{r.agent.name} · {r.agent.machine}
												</span>
											</span>
											<span className="d-btn sm">{attentionAction(r)}</span>
										</button>
									</li>
								))}
							</ul>
						</section>
					)}

					{data.items.length > 0 && (
						<section className="cu-section" aria-label="Unread results">
							<div className="d-block-head cu-section-head">
								<div className="cu-head-group">
									<span className="d-head-dot is-clear" aria-hidden="true" />
									<h2>Unread results</h2>
									<span className="cu-count">{num(data.items.length)}</span>
								</div>
								<button
									type="button"
									className="d-btn sm ghost cu-mark-all"
									disabled={bulkBusy || filteredItems.length === 0}
									onClick={() => void markBatch(filteredItems)}
								>
									<CheckCheckIcon aria-hidden="true" />
									{activeProject || activeMode !== "all"
										? `Mark ${num(filteredItems.length)} shown read`
										: "Mark all read"}
								</button>
							</div>

							{(diffCount > 0 || failedCount > 0 || allGroups.size > 1) && (
								<div className="cu-toolbar">
									{(diffCount > 0 || failedCount > 0) && (
										<div
											className="d-seg"
											role="group"
											aria-label="Filter turns"
										>
											<button
												type="button"
												aria-pressed={activeMode === "all"}
												onClick={() => setFilterMode("all")}
											>
												All ({num(allItems.length)})
											</button>
											{diffCount > 0 && (
												<button
													type="button"
													aria-pressed={activeMode === "diffs"}
													onClick={() => setFilterMode("diffs")}
												>
													With diffs ({num(diffCount)})
												</button>
											)}
											{failedCount > 0 && (
												<button
													type="button"
													aria-pressed={activeMode === "failed"}
													onClick={() => setFilterMode("failed")}
												>
													Failed ({num(failedCount)})
												</button>
											)}
										</div>
									)}

									{allGroups.size > 1 && (
										<div
											className="cu-projects"
											role="group"
											aria-label="Filter by project"
										>
											<button
												type="button"
												className={`cu-chip${activeProject === null ? " is-active" : ""}`}
												onClick={() => setProjectFilter(null)}
											>
												All projects
											</button>
											{topProjects.map(([project, items]) => (
												<button
													key={project}
													type="button"
													className={`cu-chip${activeProject === project ? " is-active" : ""}`}
													onClick={() =>
														setProjectFilter(
															activeProject === project ? null : project,
														)
													}
												>
													{project}
													<span className="cu-chip-n">{num(items.length)}</span>
												</button>
											))}
											{hasMoreProjects && (
												<select
													className="cu-project-select"
													aria-label="Choose project"
													value={activeProject ?? ""}
													onChange={(e) =>
														setProjectFilter(e.target.value || null)
													}
												>
													<option value="">
														All {num(sortedProjects.length)} projects…
													</option>
													{sortedProjects.map(([project, items]) => (
														<option key={project} value={project}>
															{project} ({num(items.length)})
														</option>
													))}
												</select>
											)}
										</div>
									)}
								</div>
							)}

							{visibleGroups.length === 0 ? (
								<div className="cu-empty cu-filter-empty">
									<p className="cu-empty-title">No matching turns</p>
									<p className="cu-empty-sub">
										No unread turns match this filter.
									</p>
									<button
										type="button"
										className="d-btn sm"
										onClick={() => {
											setFilterMode("all");
											setProjectFilter(null);
										}}
									>
										Reset filters
									</button>
								</div>
							) : (
								visibleGroups.map(([project, items]) => (
									<section className="catch-up-project" key={project}>
										<div className="cu-project-head">
											<FolderIcon aria-hidden="true" />
											<h3>{project}</h3>
											<span className="cu-project-count">
												{num(items.length)}
											</span>
											{items.length > 1 && (
												<button
													type="button"
													className="d-btn sm ghost cu-project-clear"
													disabled={bulkBusy}
													onClick={() => void markBatch(items)}
												>
													Clear project
												</button>
											)}
										</div>
										<ul className="d-card cu-card">
											{items.map((item) => (
												<li
													key={item.id}
													className="cu-item"
													data-conversation={item.id}
													data-result={item.at}
												>
													<button
														type="button"
														className="d-card-row cu-row"
														onClick={(e) => {
															const row = e.currentTarget.closest("li");
															if (row) remember(row);
															openResult(item);
														}}
													>
														<div className="cu-row-body">
															<div className="cu-row-top">
																<strong className="cu-row-name">
																	{item.name}
																</strong>
																{item.failed && (
																	<span className="cu-pill is-error">
																		Failed
																	</span>
																)}
																{item.files > 0 && (
																	<span className="cu-pill is-diff">
																		<FileDiffIcon aria-hidden="true" />
																		{num(item.files)}{" "}
																		{item.files === 1 ? "file" : "files"}
																	</span>
																)}
																<span className="cu-row-meta">
																	{[item.machine, age(item.at)]
																		.filter(Boolean)
																		.join(" · ")}
																</span>
																<ChevronRightIcon
																	className="d-card-chev"
																	aria-hidden="true"
																/>
															</div>
															<p className="cu-excerpt">{item.text}</p>
														</div>
													</button>
													<div className="catch-up-actions">
														<button
															type="button"
															className={`d-btn sm${item.files > 0 ? " is-accent" : ""}`}
															onClick={(e) => {
																const row = e.currentTarget.closest("li");
																if (row) remember(row);
																openReview(item);
															}}
														>
															Review turn
														</button>
														<button
															type="button"
															className="d-btn sm ghost"
															disabled={bulkBusy}
															onClick={() => void mark(item)}
														>
															<CheckIcon aria-hidden="true" />
															Mark read
														</button>
													</div>
												</li>
											))}
										</ul>
									</section>
								))
							)}
						</section>
					)}

					{data.coverage?.recovering ? (
						<p className="ds-banner cu-banner" role="status">
							Recovering missed results from {data.coverage.recovering}{" "}
							{data.coverage.recovering === 1
								? "conversation"
								: "conversations"}
							…
						</p>
					) : data.loading ? (
						<p className="cu-status" role="status">
							Checking conversations…
						</p>
					) : null}

					{!!data.coverage?.unavailable.length && (
						<p className="ds-banner warn cu-banner" role="status">
							Some conversation history is unavailable on{" "}
							{data.coverage.unavailable.join(", ")}.
						</p>
					)}

					{!data.loading &&
						!data.coverage?.recovering &&
						!data.coverage?.unavailable.length &&
						!data.items.length &&
						!data.requests.length && (
							<div className="cu-empty">
								<CircleCheckIcon className="cu-empty-ico" aria-hidden="true" />
								<p className="cu-empty-title">All caught up</p>
								<p className="cu-empty-sub">
									No unread results or pending requests.
								</p>
							</div>
						)}
				</>
			)}
		</section>
	);
});

export default function CatchUp({ arg, params }: PageProps) {
	return (
		<main className="d-scroll cu-scroll">
			{arg && params.at ? (
				<TurnReview id={arg} at={params.at} showHeader />
			) : (
				<Feed showHeader />
			)}
		</main>
	);
}
