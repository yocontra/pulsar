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

const PAGE =
	"d-page max-w-[900px] px-9 pt-7 pb-14 min-w-0 [overflow-wrap:anywhere] in-[[data-platform=phone]]:px-4 in-[[data-platform=phone]]:pt-3.5 in-[[data-platform=phone]]:pb-10 in-[ion-content]:px-4 in-[ion-content]:pt-3.5 in-[ion-content]:pb-10 [&_.ds-turnchg]:max-w-full [&_.ds-turnchg]:my-3";
const CHIP =
	"inline-flex items-center gap-1.5 h-[26px] px-2.5 border border-[var(--d-line,var(--ds-border))] rounded-full bg-[var(--d-raised,var(--ds-surface))] text-[var(--ds-text-2)] font-inherit text-[12px] font-[550] cursor-pointer hover:text-foreground hover:border-[var(--d-line-strong,var(--ds-border-strong))]";
const CHIP_ON =
	"bg-[var(--ds-primary-soft)] border-[color-mix(in_srgb,var(--ds-primary)_34%,transparent)] text-[var(--ds-link)]";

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
		<section ref={root} className={PAGE}>
			{showHeader && (
				<header className="d-page-head d-deck-hero mb-5">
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
				<div className="ds-banner error mb-4" role="alert">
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
				<p className="text-[var(--ds-text-3)] text-[13.5px]" role="status">
					Loading updates…
				</p>
			)}

			{data && (
				<>
					{data.requests.length > 0 && (
						<section className="mb-6" aria-label="Needs you">
							<div className="d-block-head justify-start gap-2 mb-2.5">
								<div className="inline-flex items-center gap-2 min-w-0">
									<span className="d-head-dot is-needs" aria-hidden="true" />
									<h2 className="m-0">Needs you</h2>
									<span className="inline-flex items-center justify-center flex-none whitespace-nowrap min-w-5 h-5 px-[7px] rounded-full bg-[var(--ds-surface-2)] border border-[var(--d-line,var(--ds-border))] text-[var(--ds-text-2)] font-mono text-[11px] font-semibold ds-num">
										{num(data.requests.length)}
									</span>
								</div>
								{data.requests.length > visibleRequests.length && (
									<button
										type="button"
										className="d-btn sm ghost ml-auto flex-none"
										onClick={() => navigate({ view: "needs" })}
									>
										View all {num(data.requests.length)}
										<ChevronRightIcon aria-hidden="true" />
									</button>
								)}
							</div>
							<ul className="d-card">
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
						<section className="mb-6" aria-label="Unread results">
							<div className="d-block-head justify-start gap-2 mb-2.5">
								<div className="inline-flex items-center gap-2 min-w-0">
									<span className="d-head-dot is-clear" aria-hidden="true" />
									<h2 className="m-0">Unread results</h2>
									<span className="inline-flex items-center justify-center flex-none whitespace-nowrap min-w-5 h-5 px-[7px] rounded-full bg-[var(--ds-surface-2)] border border-[var(--d-line,var(--ds-border))] text-[var(--ds-text-2)] font-mono text-[11px] font-semibold ds-num">
										{num(data.items.length)}
									</span>
								</div>
								<button
									type="button"
									className="d-btn sm ghost ml-auto flex-none"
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
								<div className="flex flex-wrap items-center gap-x-3 gap-y-2 mb-3.5">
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
											className="flex flex-wrap items-center gap-1.5"
											role="group"
											aria-label="Filter by project"
										>
											<button
												type="button"
												className={`${CHIP}${activeProject === null ? ` ${CHIP_ON}` : ""}`}
												onClick={() => setProjectFilter(null)}
											>
												All projects
											</button>
											{topProjects.map(([project, items]) => (
												<button
													key={project}
													type="button"
													className={`${CHIP}${activeProject === project ? ` ${CHIP_ON}` : ""}`}
													onClick={() =>
														setProjectFilter(
															activeProject === project ? null : project,
														)
													}
												>
													{project}
													<span className="text-[var(--ds-text-3)] font-mono text-[11px]">
														{num(items.length)}
													</span>
												</button>
											))}
											{hasMoreProjects && (
												<select
													className="h-[26px] max-w-[180px] px-2 border border-[var(--d-line,var(--ds-border))] rounded-full bg-[var(--d-raised,var(--ds-surface))] text-[var(--ds-text-2)] text-[12px] font-[550] cursor-pointer"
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
								<div className="flex flex-col items-center text-center gap-1.5 px-6 py-9 border border-[var(--d-line,var(--ds-border))] rounded-[14px] bg-[var(--d-raised,var(--ds-surface))]">
									<p className="m-0 text-[15px] font-[650] text-[var(--ds-text)]">
										No matching turns
									</p>
									<p className="mt-0 mb-1.5 text-[13.5px] text-[var(--ds-text-2)]">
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
									<section className="[&+&]:mt-[18px]" key={project}>
										<div className="flex items-center gap-[7px] mb-2 text-[var(--ds-text-2)]">
											<FolderIcon
												className="size-3.5 text-[var(--ds-text-3)] flex-none"
												aria-hidden="true"
											/>
											<h3 className="m-0 text-[var(--ds-text)] text-[13.5px] font-semibold">
												{project}
											</h3>
											<span className="inline-flex items-center justify-center flex-none whitespace-nowrap min-w-5 h-5 px-[7px] rounded-full bg-[var(--ds-surface-2)] border border-[var(--d-line,var(--ds-border))] text-[var(--ds-text-2)] font-mono text-[11px] font-semibold ds-num">
												{num(items.length)}
											</span>
											{items.length > 1 && (
												<button
													type="button"
													className="d-btn sm ghost ml-auto"
													disabled={bulkBusy}
													onClick={() => void markBatch(items)}
												>
													Clear project
												</button>
											)}
										</div>
										<ul className="d-card">
											{items.map((item) => (
												<li
													key={item.id}
													className="flex flex-col"
													data-conversation={item.id}
													data-result={item.at}
												>
													<button
														type="button"
														className="d-card-row px-4 py-3"
														onClick={(e) => {
															const row = e.currentTarget.closest("li");
															if (row) remember(row);
															openResult(item);
														}}
													>
														<div className="ds-stack gap-1.5 w-full">
															<div className="flex flex-wrap items-center gap-x-2 gap-y-1.5 min-w-0">
																<strong className="text-[14px] font-semibold text-[var(--ds-text)] min-w-0">
																	{item.name}
																</strong>
																{item.failed && (
																	<span className="ds-pill ds-tone-danger h-5">
																		Failed
																	</span>
																)}
																{item.files > 0 && (
																	<span className="ds-pill ds-tone-primary h-5 font-mono ds-num [&>svg]:size-3">
																		<FileDiffIcon aria-hidden="true" />
																		{num(item.files)}{" "}
																		{item.files === 1 ? "file" : "files"}
																	</span>
																)}
																<span className="ml-auto max-sm:ml-0 text-[var(--ds-text-3)] text-[12px] ds-num whitespace-nowrap">
																	{[item.machine, age(item.at)]
																		.filter(Boolean)
																		.join(" · ")}
																</span>
																<ChevronRightIcon
																	className="d-card-chev"
																	aria-hidden="true"
																/>
															</div>
															<p className="m-0 text-[var(--ds-text-2)] text-[13.5px] leading-[1.48] line-clamp-3">
																{item.text}
															</p>
														</div>
													</button>
													<div className="catch-up-actions flex flex-wrap items-center gap-2 px-4 pt-2 pb-2.5 border-t border-[color-mix(in_srgb,var(--d-line,var(--ds-border))_65%,transparent)]">
														<button
															type="button"
															className={`d-btn sm${item.files > 0 ? " border-[color-mix(in_srgb,var(--ds-primary)_30%,transparent)] bg-[var(--ds-primary-soft)] text-[var(--ds-link)]" : ""}`}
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
						<p className="ds-banner mb-4" role="status">
							Recovering missed results from {data.coverage.recovering}{" "}
							{data.coverage.recovering === 1
								? "conversation"
								: "conversations"}
							…
						</p>
					) : data.loading ? (
						<p className="text-[var(--ds-text-3)] text-[13.5px]" role="status">
							Checking conversations…
						</p>
					) : null}

					{!!data.coverage?.unavailable.length && (
						<p className="ds-banner warn mb-4" role="status">
							Some conversation history is unavailable on{" "}
							{data.coverage.unavailable.join(", ")}.
						</p>
					)}

					{!data.loading &&
						!data.coverage?.recovering &&
						!data.coverage?.unavailable.length &&
						!data.items.length &&
						!data.requests.length && (
							<div className="flex flex-col items-center text-center gap-1.5 px-6 py-9 border border-[var(--d-line,var(--ds-border))] rounded-[14px] bg-[var(--d-raised,var(--ds-surface))]">
								<CircleCheckIcon
									className="size-[26px] text-[var(--ds-success-text)] mb-1"
									aria-hidden="true"
								/>
								<p className="m-0 text-[15px] font-[650] text-[var(--ds-text)]">
									All caught up
								</p>
								<p className="mt-0 mb-1.5 text-[13.5px] text-[var(--ds-text-2)]">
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
		<main className="d-scroll">
			{arg && params.at ? (
				<TurnReview id={arg} at={params.at} showHeader />
			) : (
				<Feed showHeader />
			)}
		</main>
	);
}
