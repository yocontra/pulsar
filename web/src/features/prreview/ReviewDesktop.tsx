/**
 * The desktop PR review page (`#/pr/<agent>`): the PR's head line, a
 * "Submit review" popover, and tabs Summary / Files / Checks. Files lists
 * the changed files on the left and every file's diff on the right, with
 * review threads at their lines and a comment button on each line.
 */
import { ArrowLeftIcon } from "lucide-react";
import { Popover } from "radix-ui";
import { type ReactNode, useEffect, useRef, useState } from "react";
import type { AgentRow, GitPrReview } from "../../api/types.ts";
import { Counts, FileList, StatusMark } from "../../changes/FileList.tsx";
import { splitPath } from "../../changes/model.ts";
import type { PageProps } from "../../lib/registry.tsx";
import { navigate } from "../../lib/router.ts";
import { observer } from "../../lib/signals.ts";
import { findAgent } from "../../lib/store.ts";
import { checksSummary } from "../git/PrCard.tsx";
import { asChanged, openThreads, useReview } from "./data.ts";
import {
	type ReviewTarget,
	useReviewNote,
	useReviewProgress,
} from "./progress.ts";
import {
	Checks,
	EMPTY_REVIEW_DRAFT,
	FileReview,
	noPrText,
	PrHead,
	REVIEW_TABS,
	type ReviewDraft,
	ReviewForm,
	type ReviewTab,
	Summary,
	ThreadsTruncated,
} from "./Review.tsx";
import { ReviewNavigation, UnanchoredDrafts } from "./ReviewNavigation.tsx";
import "../../changes/changes.css";
import "../git/git.css";
import "./prreview.css";

function WhenNear({ children }: { children: ReactNode }) {
	const ref = useRef<HTMLDivElement | null>(null);
	const [near, setNear] = useState(false);
	useEffect(() => {
		const el = ref.current;
		if (!el || near) return;
		const io = new IntersectionObserver(
			(es) => {
				if (es.some((e) => e.isIntersecting)) setNear(true);
			},
			{ rootMargin: "600px 0px" },
		);
		io.observe(el);
		return () => io.disconnect();
	}, [near]);
	return (
		<div ref={ref} className={near ? undefined : "min-h-[120px]"}>
			{near ? children : null}
		</div>
	);
}

function Files({ agent, r }: { agent: AgentRow; r: GitPrReview }) {
	const [layout, setLayout] = useState<"split" | "unified">("split");
	const [current, setCurrent] = useState<ReviewTarget | null>(null);
	const progress = useReviewProgress(r);
	const pane = useRef<HTMLDivElement | null>(null);
	function go(target: ReviewTarget) {
		setCurrent(target);
		pane.current
			?.querySelector(`[data-file="${CSS.escape(target.path)}"]`)
			?.scrollIntoView({ block: "start" });
	}
	if (r.files.length === 0)
		return (
			<p className="prv-empty m-0 px-5 py-4 text-muted-foreground text-[13px]">
				{r.message ?? "No files changed."}
			</p>
		);
	return (
		<>
			<ThreadsTruncated r={r} />
			<div className="grid grid-cols-[minmax(200px,260px)_minmax(0,1fr)] items-start min-h-0">
				<nav
					className="prv-files-nav sticky top-0 max-h-[calc(100vh-140px)] overflow-auto py-2 border-r border-[var(--ds-border)]"
					aria-label="Files"
				>
					<FileList
						files={r.files.map(asChanged)}
						label="Changed files"
						reviewed={(f) => progress.has(f.path)}
						selected={current?.path ?? null}
						onSelect={(f) => go({ path: f.path })}
					/>
					{r.truncated && (
						<p className="my-1 mx-3.5 text-[12px] text-[var(--ds-text-2)]">
							Showing the first {r.files.length} files.
						</p>
					)}
				</nav>
				<div className="grid gap-4 px-4 pt-3 pb-10 min-w-0" ref={pane}>
					<div className="sticky top-0 z-[2] py-1.5 bg-[var(--ds-bg)] flex flex-wrap justify-between gap-1.5">
						<ReviewNavigation r={r} current={current} go={go} />
						<div className="cv-modes" role="radiogroup" aria-label="Layout">
							{(["split", "unified"] as const).map((l) => (
								<button
									key={l}
									type="button"
									role="radio"
									aria-checked={layout === l}
									className={`cv-mode${layout === l ? " on" : ""}`}
									onClick={() => setLayout(l)}
								>
									{l === "split" ? "Split" : "Unified"}
								</button>
							))}
						</div>
					</div>
					{r.files.map((f) => {
						const { dir, name } = splitPath(f.path);
						const open = openThreads(r.threads, f.path);
						return (
							<section
								key={f.path}
								className="ds-card shadow-[var(--ds-shadow-xs,0_1px_2px_rgba(0,0,0,0.04))] overflow-hidden min-w-0 scroll-mt-[76px]"
								data-file={f.path}
								aria-label={f.path}
							>
								<h3 className="prv-file-head flex items-center gap-2 m-0 px-3 py-2 bg-[var(--ds-surface-2)] border-b border-[var(--ds-border)] text-[13px] font-medium">
									<StatusMark file={asChanged(f)} />
									<span className="cv-name">
										<span className="cv-base">{name}</span>
										{f.oldPath ? (
											<span className="cv-dir">from {f.oldPath}</span>
										) : (
											dir && (
												<span className="cv-dir">{dir.replace(/\/$/, "")}</span>
											)
										)}
									</span>
									{open > 0 && (
										<span className="text-[var(--ds-needs-text)] text-[11.5px] whitespace-nowrap">
											{open} open
										</span>
									)}
									<Counts file={asChanged(f)} />
								</h3>
								<WhenNear>
									<FileReview
										agent={agent}
										r={r}
										file={f}
										layout={layout}
										thread={
											current?.path === f.path ? current.thread : undefined
										}
										mobile={false}
									/>
								</WhenNear>
							</section>
						);
					})}
				</div>
			</div>
		</>
	);
}

function SubmitReview({ agent, r }: { agent: AgentRow; r: GitPrReview }) {
	const [open, setOpen] = useState(false);
	const [draft, setDraft] = useReviewNote<ReviewDraft>(
		r,
		["verdict"],
		EMPTY_REVIEW_DRAFT,
	);
	return (
		<Popover.Root open={open} onOpenChange={setOpen}>
			<Popover.Trigger asChild>
				<button type="button" className="d-btn primary sm">
					Submit review
				</button>
			</Popover.Trigger>
			<Popover.Portal>
				<Popover.Content
					className="prv-pop g-pop"
					align="end"
					sideOffset={6}
					aria-label="Submit review"
				>
					{open && (
						<ReviewForm
							agentId={agent.id}
							r={r}
							mobile={false}
							draft={draft}
							onDraft={setDraft}
							onDone={() => setOpen(false)}
						/>
					)}
				</Popover.Content>
			</Popover.Portal>
		</Popover.Root>
	);
}

function ReviewDesktopImpl({ arg, params }: PageProps) {
	const agent = findAgent(arg);
	const q = useReview(arg);
	const r = q.data;
	const [tab, setTab] = useState<ReviewTab>(
		REVIEW_TABS.includes(params.t as ReviewTab)
			? (params.t as ReviewTab)
			: "summary",
	);
	const back = (
		<button
			type="button"
			className="d-btn ghost sm"
			onClick={() => navigate({ view: "agent", id: arg })}
		>
			<ArrowLeftIcon aria-hidden="true" />
			{agent?.name ?? "Back"}
		</button>
	);
	if (!agent || !r?.pr)
		return (
			<main className="prv-page ds-page" aria-label="Pull request review">
				<header className="flex items-start gap-3 px-5 py-3 border-b border-border [&>.prv-title]:flex-1 [&>.prv-title]:min-w-0">
					{back}
				</header>
				<p
					className="prv-empty m-0 px-5 py-4 text-muted-foreground text-[13px]"
					role="status"
				>
					{agent ? noPrText(r, q.error) : "This agent is gone."}
				</p>
			</main>
		);
	const open = openThreads(r.threads);
	const sum = checksSummary(r.checks);
	const label: Record<ReviewTab, ReactNode> = {
		summary: "Summary",
		files: (
			<>
				Files{" "}
				<span className="text-[11.5px] text-[var(--ds-text-2)] ds-num">
					{r.files.length}
				</span>
				{(open > 0 || r.threadsTruncated) && (
					<span className="text-[11.5px] text-[var(--ds-needs-text)] ds-num">
						{open}
						{r.threadsTruncated ? "+" : ""} open
					</span>
				)}
			</>
		),
		checks: (
			<>
				Checks <span className={`g-sum ${sum.tone}`}>{sum.text}</span>
			</>
		),
	};
	return (
		<main className="prv-page ds-page" aria-label="Pull request review">
			<header className="flex items-start gap-3 px-5 py-3 border-b border-border [&>.prv-title]:flex-1 [&>.prv-title]:min-w-0">
				{back}
				<PrHead r={r} />
				<SubmitReview key={`${agent.id}:${r.pr.url}`} agent={agent} r={r} />
			</header>
			<UnanchoredDrafts r={r} />
			<div
				className="flex gap-1 px-5 border-b border-border"
				role="tablist"
				aria-label="Review"
			>
				{REVIEW_TABS.map((t) => (
					<button
						key={t}
						type="button"
						role="tab"
						id={`prv-tab-${t}`}
						aria-selected={tab === t}
						aria-controls="prv-panel"
						className={`prv-tab${tab === t ? " on" : ""}`}
						onClick={() => setTab(t)}
					>
						{label[t]}
					</button>
				))}
			</div>
			<section
				id="prv-panel"
				role="tabpanel"
				aria-labelledby={`prv-tab-${tab}`}
				className={`prv-panel ${tab} min-w-0${tab === "summary" || tab === "checks" ? " px-5 py-4 max-w-[860px]" : ""}`}
			>
				{tab === "summary" && <Summary r={r} onFiles={() => setTab("files")} />}
				{tab === "files" && <Files key={r.pr.url} agent={agent} r={r} />}
				{tab === "checks" && <Checks checks={r.checks} />}
			</section>
		</main>
	);
}

export default observer(ReviewDesktopImpl);
