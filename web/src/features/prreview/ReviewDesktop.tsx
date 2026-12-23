import { ArrowLeftIcon } from "lucide-react";
import { Popover } from "radix-ui";
import { type ReactNode, useEffect, useRef, useState } from "react";
import type { AgentRow, GitPrReview } from "../../api/types.ts";
import { observer } from "../../base/signals.ts";
import { FileList } from "../../changes/FileList.tsx";
import {
	EmptyState,
	PageHeader,
	plural,
	SegmentedControl,
} from "../../ds/index.ts";
import type { PageProps } from "../../lib/registry.tsx";
import { navigate } from "../../lib/router.ts";
import { findAgent } from "../../lib/store.ts";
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
	PrFileHead,
	PrHead,
	REVIEW_TAB_LABEL,
	REVIEW_TABS,
	type ReviewDraft,
	ReviewForm,
	ReviewMissing,
	type ReviewTab,
	Summary,
	ThreadsTruncated,
} from "./Review.tsx";
import { ReviewNavigation, UnanchoredDrafts } from "./ReviewNavigation.tsx";
import "../../changes/changes.css";
import "../git/git.css";
import "./prreview.css";

const LAYOUTS = [
	{ value: "split", label: "Split" },
	{ value: "unified", label: "Unified" },
] as const;

function WhenNear({ children }: { children: ReactNode }) {
	const ref = useRef<HTMLDivElement | null>(null);
	const [near, setNear] = useState(false);
	useEffect(() => {
		const el = ref.current;
		if (!el || near) return;
		const io = new IntersectionObserver(
			(es) => es.some((e) => e.isIntersecting) && setNear(true),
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
	const go = (target: ReviewTarget) => {
		setCurrent(target);
		pane.current
			?.querySelector(`[data-file="${CSS.escape(target.path)}"]`)
			?.scrollIntoView({ block: "start" });
	};
	if (!r.files.length)
		return <EmptyState text={r.message ?? "No files changed."} />;
	return (
		<>
			<ThreadsTruncated r={r} />
			<div className="prv-files grid grid-cols-[minmax(180px,260px)_minmax(0,1fr)] items-start min-h-0 min-w-0">
				<nav
					className="prv-files-nav sticky top-0 max-h-[calc(100vh-140px)] min-w-0 overflow-x-hidden overflow-y-auto py-2 border-r border-[var(--ds-border)]"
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
						<p className="my-1 mx-3.5 text-[length:var(--ds-text-caption)] text-[var(--ds-text-2)]">
							Showing the first {plural(r.files.length, "file")}.
						</p>
					)}
				</nav>
				<div className="grid gap-4 px-4 pt-3 pb-10 min-w-0" ref={pane}>
					<div className="sticky top-0 z-[2] py-1.5 bg-[var(--ds-bg)] flex flex-wrap items-center justify-between gap-1.5 min-w-0">
						<ReviewNavigation r={r} current={current} go={go} />
						<SegmentedControl
							label="Layout"
							value={layout}
							options={LAYOUTS}
							onChange={setLayout}
						/>
					</div>
					{r.files.map((f) => {
						const open = openThreads(r.threads, f.path);
						return (
							<section
								key={f.path}
								className="ds-card shadow-[var(--ds-shadow-xs,0_1px_2px_rgba(0,0,0,0.04))] overflow-hidden min-w-0 scroll-mt-[76px]"
								data-file={f.path}
								aria-label={f.path}
							>
								<h3 className="prv-file-head flex items-center gap-2 min-w-0 m-0 px-3 py-2 bg-[var(--ds-surface-2)] border-b border-[var(--ds-border)] text-[length:var(--ds-text-secondary)] font-medium">
									<PrFileHead
										f={f}
										showBase
										extra={
											open > 0 && (
												<span className="flex-none text-[var(--ds-text-2)] text-[length:var(--ds-text-caption)] whitespace-nowrap">
													{open} open
												</span>
											)
										}
									/>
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
				<button type="button" className="ds-btn is-primary is-sm">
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
	const toAgent = () => navigate({ view: "agent", id: arg });
	if (!agent || !r?.pr)
		return (
			<main className="prv-page ds-page" aria-label="Pull request review">
				<PageHeader
					title="Pull request"
					subtitle={agent?.name}
					onBack={agent ? toAgent : undefined}
					backLabel={agent ? `Back to ${agent.name}` : "Back"}
				/>
				<div className="w-full max-w-[880px] mx-auto px-5 py-4 min-w-0">
					<ReviewMissing
						agent={agent}
						r={r}
						error={q.error}
						onRetry={() => q.refetch()}
						onBack={toAgent}
					/>
				</div>
			</main>
		);
	return (
		<main className="prv-page ds-page" aria-label="Pull request review">
			<header className="flex flex-wrap items-start gap-x-3 gap-y-2 px-5 py-3 border-b border-border [&>.prv-title]:flex-[1_1_16rem] [&>.prv-title]:min-w-0">
				<button
					type="button"
					className="ds-btn is-ghost is-sm max-w-[14rem] min-w-0"
					aria-label={`Back to ${agent.name}`}
					onClick={toAgent}
				>
					<ArrowLeftIcon aria-hidden="true" />
					<span className="ds-ellipsis">{agent.name}</span>
				</button>
				<PrHead r={r} />
				<SubmitReview key={`${agent.id}:${r.pr.url}`} agent={agent} r={r} />
			</header>
			<UnanchoredDrafts r={r} />
			<div className="px-5 py-2 border-b border-border min-w-0">
				<SegmentedControl
					label="Review"
					kind="tabs"
					value={tab}
					options={REVIEW_TABS.map((t) => ({
						value: t,
						label: REVIEW_TAB_LABEL[t],
						...(t === "files" ? { count: r.files.length } : {}),
					}))}
					onChange={setTab}
				/>
			</div>
			<section
				role="tabpanel"
				aria-label={REVIEW_TAB_LABEL[tab]}
				className={`prv-panel ${tab} min-w-0${tab === "summary" || tab === "checks" ? " w-full max-w-[880px] mx-auto px-5 py-4" : ""}`}
			>
				{tab === "summary" && (
					<Summary
						r={r}
						onFiles={() => setTab("files")}
						onChecks={() => setTab("checks")}
					/>
				)}
				{tab === "files" && <Files key={r.pr.url} agent={agent} r={r} />}
				{tab === "checks" && <Checks checks={r.checks} />}
			</section>
		</main>
	);
}

export default observer(ReviewDesktopImpl);
