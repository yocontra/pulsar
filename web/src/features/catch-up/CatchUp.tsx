import "./catch-up.css";
import {
	CheckCheckIcon,
	CheckIcon,
	CircleCheckIcon,
	FileDiffIcon,
	XIcon,
} from "lucide-react";
import { useLayoutEffect, useRef, useState } from "react";
import { request } from "../../api/client.ts";
import type { AttentionItem, CatchUpItem } from "../../api/types.ts";
import { observer } from "../../base/signals.ts";
import { useLive } from "../../data/hooks.ts";
import {
	confirmAction,
	EmptyState,
	ErrorState,
	LoadingRows,
	PageHeader,
	SectionHeader,
	SegmentedControl,
	Select,
	timeText,
} from "../../ds/index.ts";
import { num } from "../../lib/format.ts";
import type { PageProps } from "../../lib/registry.tsx";
import { navigate, route } from "../../lib/router.ts";
import { findAgent } from "../../lib/store.ts";
import {
	CHUNK,
	CONFIRM_ABOVE,
	GROUP_ROWS,
	MORE_ROWS,
	runInChunks,
	SOLO_ROWS,
} from "./bulk.ts";
import {
	catchUpRoute,
	openReview,
	saveAllRead,
	saveRead,
} from "./navigation.ts";
import { readDone } from "./read.ts";
import { TurnReview } from "./TurnReview.tsx";

export const CATCHUP_PAGE =
	"catch-up mx-auto min-w-0 [overflow-wrap:anywhere] [&_.ds-turnchg]:max-w-full [&_.ds-turnchg]:my-3";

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
	agent,
}: {
	/** Show only the updates of this agent and its subagents. */
	agent?: string;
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
	const [retryItems, setRetryItems] = useState<CatchUpItem[]>([]);
	const [bulkBusy, setBulkBusy] = useState(false);
	const [progress, setProgress] = useState("");
	const [filterMode, setFilterMode] = useState<FilterMode>("all");
	const [projectFilter, setProjectFilter] = useState<string | null>(null);
	const [limits, setLimits] = useState<Record<string, number>>({});

	async function mark(item: CatchUpItem) {
		try {
			const done = await saveRead(item);
			setRetryItems([]);
			await query.refetch();
			readDone([done]);
		} catch {
			setRetryItems([item]);
		}
	}

	// A large batch asks first; after it, a toast offers Undo.
	async function markBatch(items: CatchUpItem[], ask = true) {
		if (!items.length || bulkBusy) return;
		if (
			ask &&
			items.length > CONFIRM_ABOVE &&
			!(await confirmAction({
				title: `Mark ${num(items.length)} updates read?`,
				body: "You can undo this right after.",
				confirmLabel: "Mark read",
			}))
		)
			return;
		setBulkBusy(true);
		try {
			const { done, failed } = await runInChunks(
				items,
				saveAllRead,
				(done, total) =>
					setProgress(
						total > CHUNK ? `Marking ${num(done)} of ${num(total)}…` : "",
					),
			);
			setRetryItems(failed);
			await query.refetch();
			readDone(done);
		} finally {
			setProgress("");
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

	const allItems = (data?.items ?? []).filter(
		(item) =>
			!agent || item.id === agent || item.id.startsWith(`${agent}/sub:`),
	);
	const agentName = agent ? (findAgent(agent)?.name ?? "one agent") : "";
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
	const baseRows = visibleGroups.length > 1 ? GROUP_ROWS : SOLO_ROWS;

	const modes = [
		{ value: "all" as const, label: "All" },
		...(diffCount > 0
			? [{ value: "diffs" as const, label: "With diffs" }]
			: []),
		...(failedCount > 0 ? [{ value: "failed" as const, label: "Failed" }] : []),
	];
	const filtered = !!activeProject || activeMode !== "all";
	const settled =
		!!data &&
		!data.loading &&
		!data.coverage?.recovering &&
		!data.coverage?.unavailable.length;

	return (
		<section ref={root} className={CATCHUP_PAGE}>
			{retryItems.length > 0 && (
				<ErrorState
					inline
					className="mb-4"
					what={
						retryItems.length === 1
							? "save your read position"
							: `mark ${num(retryItems.length)} updates read`
					}
					onRetry={() =>
						retryItems.length === 1 && retryItems[0]
							? mark(retryItems[0])
							: markBatch(retryItems, false)
					}
				/>
			)}
			{query.isError && (
				<ErrorState
					inline={!!data}
					className="mb-4"
					what="load updates"
					error={query.error}
					onRetry={() => query.refetch()}
				/>
			)}

			{query.isPending && <LoadingRows rows={4} label="Loading updates" />}

			{agent && (
				<p className="cu-chip">
					<span className="truncate">Only {agentName}</span>
					<button
						type="button"
						className="cu-chip-x"
						aria-label="Show updates from all agents"
						title="Show updates from all agents"
						onClick={() => navigate(catchUpRoute, { replace: true })}
					>
						<XIcon aria-hidden="true" />
					</button>
				</p>
			)}

			{data && (
				<>
					{allItems.length > 0 && (
						<section className="mb-6" aria-label="Unread updates">
							<SectionHeader
								className="cu-head"
								title="Unread updates"
								count={num(filteredItems.length)}
								actions={
									<button
										type="button"
										className="ds-btn"
										disabled={bulkBusy || filteredItems.length === 0}
										onClick={() => void markBatch(filteredItems)}
									>
										<CheckCheckIcon aria-hidden="true" />
										{filtered
											? `Mark ${num(filteredItems.length)} read`
											: "Mark all read"}
									</button>
								}
							/>
							{progress && (
								<p className="cu-note" role="status">
									{progress}
								</p>
							)}

							{(modes.length > 1 || allGroups.size > 1) && (
								<div className="cu-filters">
									{modes.length > 1 && (
										<SegmentedControl
											label="Filter updates"
											value={activeMode}
											options={modes}
											onChange={setFilterMode}
										/>
									)}
									{allGroups.size > 1 && (
										<Select
											wrapClassName="cu-select"
											aria-label="Choose project"
											value={activeProject ?? ""}
											onChange={(e) =>
												setProjectFilter(e.currentTarget.value || null)
											}
											options={[
												{
													value: "",
													label: `All projects (${num(sortedProjects.length)})`,
												},
												...sortedProjects.map(([project, items]) => ({
													value: project,
													label: `${project} (${num(items.length)})`,
												})),
											]}
										/>
									)}
								</div>
							)}
							{visibleGroups.length === 0 ? (
								<EmptyState
									text="No unread updates match this filter."
									action={{
										label: "Reset filters",
										onClick: () => {
											setFilterMode("all");
											setProjectFilter(null);
										},
									}}
								/>
							) : (
								visibleGroups.map(([project, items]) => {
									const limit = limits[project] ?? baseRows;
									const rest = items.length - limit;
									return (
										<section className="cu-group" key={project}>
											<SectionHeader
												as="h3"
												className="cu-project"
												title={project}
												count={num(items.length)}
												actions={
													items.length > 1 &&
													visibleGroups.length > 1 && (
														<button
															type="button"
															className="ds-btn"
															disabled={bulkBusy}
															onClick={() => void markBatch(items)}
														>
															Mark project read
														</button>
													)
												}
											/>
											<ul className="cu-list">
												{items.slice(0, limit).map((item) => (
													<li
														key={item.id}
														className="cu-row"
														data-conversation={item.id}
														data-result={item.at}
													>
														<button
															type="button"
															className="cu-result"
															onClick={(e) => {
																const row = e.currentTarget.closest("li");
																if (row) remember(row);
																openReview(item);
															}}
														>
															<span className="cu-line">
																<strong className="cu-name">{item.name}</strong>
																<span className="cu-time ds-num">
																	{timeText(item.at, "short")}
																</span>
															</span>
															<span className="cu-text">{item.text}</span>
															<span className="cu-meta">
																{item.failed && (
																	<span className="ds-pill ds-tone-danger">
																		Failed
																	</span>
																)}
																{item.files > 0 && (
																	<span className="ds-pill ds-num [&>svg]:size-3">
																		<FileDiffIcon aria-hidden="true" />
																		{num(item.files)}{" "}
																		{item.files === 1 ? "file" : "files"}
																	</span>
																)}
																<span className="truncate">{item.machine}</span>
															</span>
														</button>
														<button
															type="button"
															className="ds-btn cu-mark"
															aria-label="Mark read"
															title="Mark read"
															disabled={bulkBusy}
															onClick={() => void mark(item)}
														>
															<CheckIcon aria-hidden="true" />
															<span>Mark read</span>
														</button>
													</li>
												))}
											</ul>
											{rest > 0 && (
												<button
													type="button"
													className="ds-btn cu-more"
													onClick={() =>
														setLimits((old) => ({
															...old,
															[project]: limit + MORE_ROWS,
														}))
													}
												>
													Show {num(Math.min(rest, MORE_ROWS))} more
													{rest > MORE_ROWS ? ` of ${num(rest)}` : ""}
												</button>
											)}
										</section>
									);
								})
							)}
						</section>
					)}

					{data.coverage?.recovering ? (
						<p className="ds-banner mb-4" role="status">
							Recovering missed updates from {data.coverage.recovering}{" "}
							{data.coverage.recovering === 1
								? "conversation"
								: "conversations"}
							…
						</p>
					) : data.loading ? (
						<p className="cu-note" role="status">
							Checking conversations…
						</p>
					) : null}

					{!!data.coverage?.unavailable.length && (
						<p className="ds-banner mb-4" role="status">
							Some conversation history is unavailable on{" "}
							{data.coverage.unavailable.join(", ")}.
						</p>
					)}

					{settled && !allItems.length && (
						<EmptyState
							icon={<CircleCheckIcon aria-hidden="true" />}
							text={
								agent
									? `No unread updates from ${agentName}.`
									: "No unread updates."
							}
						/>
					)}
				</>
			)}
		</section>
	);
});

export default function CatchUp({ arg, params }: PageProps) {
	return (
		<main className="d-scroll">
			{arg && params.at ? (
				<TurnReview id={arg} at={params.at} showHeader />
			) : (
				<>
					<PageHeader
						title="Inbox"
						actions={
							<button
								type="button"
								className="ds-btn"
								onClick={() => navigate({ view: "needs" })}
							>
								View requests
							</button>
						}
					/>
					<Feed agent={arg} />
				</>
			)}
		</main>
	);
}
