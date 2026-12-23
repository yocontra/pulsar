import { useState } from "react";
import type { AgentRow, GitPrReview } from "../../api/types.ts";
import { observer } from "../../base/signals.ts";
import { FileList } from "../../changes/FileList.tsx";
import { splitPath } from "../../changes/model.ts";
import { EmptyState } from "../../ds/index.ts";
import type { PageProps } from "../../lib/registry.tsx";
import { navigate } from "../../lib/router.ts";
import { findAgent } from "../../lib/store.ts";
import { PageShell } from "../../mobile-ui/PageShell.tsx";
import { PhoneSegmented } from "../../mobile-ui/SegmentedControl.tsx";
import { SheetShell } from "../../mobile-ui/SheetShell.tsx";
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

const openFile = (id: string, target: ReviewTarget, replace = false) =>
	navigate(
		{
			view: "page",
			name: "pr",
			arg: id,
			params: {
				f: target.path,
				...(target.thread ? { thread: target.thread } : {}),
			},
		},
		{ replace },
	);

function ReviewSheet({
	agent,
	r,
	open,
	onClose,
}: {
	agent: AgentRow;
	r: GitPrReview;
	open: boolean;
	onClose: () => void;
}) {
	const [draft, setDraft] = useReviewNote<ReviewDraft>(
		r,
		["verdict"],
		EMPTY_REVIEW_DRAFT,
	);
	return (
		<SheetShell
			open={open}
			onClose={onClose}
			title="Submit review"
			detents={[0, 1]}
			initial={1}
			className="g-modal"
			testId="review-sheet"
		>
			<div className="p-sheet-pad">
				{open && (
					<ReviewForm
						agentId={agent.id}
						r={r}
						mobile
						draft={draft}
						onDraft={setDraft}
						onDone={onClose}
					/>
				)}
			</div>
		</SheetShell>
	);
}

function Overview({
	agent,
	r,
	tab,
	setTab,
	onReview,
}: {
	agent: AgentRow;
	r: GitPrReview;
	tab: ReviewTab;
	setTab: (t: ReviewTab) => void;
	onReview: () => void;
}) {
	const progress = useReviewProgress(r);
	const open = openThreads(r.threads);
	const sum = checksSummary(r.checks);
	return (
		<div className="prv-phone">
			<PrHead r={r} />
			<UnanchoredDrafts r={r} />
			<PhoneSegmented
				label="Review"
				role="tablist"
				itemRole="tab"
				className="p-seg prv-seg w-full"
				value={tab}
				options={REVIEW_TABS.map((t) => ({
					value: t,
					label: REVIEW_TAB_LABEL[t],
				}))}
				onChange={setTab}
			/>
			<div
				role="tabpanel"
				aria-label={REVIEW_TAB_LABEL[tab]}
				className="grid gap-3 min-w-0"
			>
				{tab === "summary" && (
					<Summary
						r={r}
						onFiles={() => setTab("files")}
						onChecks={() => setTab("checks")}
					/>
				)}
				{tab === "files" &&
					(!r.files.length ? (
						<EmptyState text={r.message ?? "No files changed."} />
					) : (
						<>
							<ThreadsTruncated r={r} />
							{(open > 0 || r.threadsTruncated) && (
								<p className="m-0 text-[length:var(--ds-text-footnote)] text-(--ds-text-2)">
									{open}
									{r.threadsTruncated ? "+" : ""} open{" "}
									{open === 1 && !r.threadsTruncated ? "thread" : "threads"}
								</p>
							)}
							<ReviewNavigation
								r={r}
								current={null}
								go={(target) => openFile(agent.id, target)}
							/>
							<FileList
								files={r.files.map(asChanged)}
								label="Changed files"
								reviewed={(f) => progress.has(f.path)}
								onSelect={(f) => openFile(agent.id, { path: f.path })}
							/>
						</>
					))}
				{tab === "checks" && (
					<>
						<p
							className={`g-sum ${sum.tone} m-0 text-[length:var(--ds-text-footnote)]`}
						>
							{sum.text}
						</p>
						<Checks checks={r.checks} />
					</>
				)}
			</div>
			<div className="prv-submit-bar">
				<button type="button" className="m-btn" onClick={onReview}>
					Submit review
				</button>
			</div>
		</div>
	);
}

function FilePage({
	agent,
	r,
	path,
	thread,
}: {
	agent: AgentRow;
	r: GitPrReview;
	path: string;
	thread?: string;
}) {
	const f = r.files.find((x) => x.path === path);
	if (!f)
		return (
			<EmptyState
				text="This file is not in the pull request any more."
				action={{
					label: "Back to the files",
					onClick: () =>
						navigate(
							{
								view: "page",
								name: "pr",
								arg: agent.id,
								params: { t: "files" },
							},
							{ replace: true },
						),
				}}
			/>
		);
	return (
		<div className="prv-phone prv-phone-file">
			<h2 className="cv-section-head">
				<PrFileHead f={f} />
			</h2>
			<ReviewNavigation
				r={r}
				current={{ path, thread }}
				go={(target) => openFile(agent.id, target, true)}
			/>
			<FileReview
				key={`${r.pr?.url}:${path}`}
				agent={agent}
				r={r}
				file={f}
				layout="unified"
				mobile
				thread={thread}
			/>
		</div>
	);
}

function ReviewPhoneImpl({ arg, params }: PageProps) {
	const agent = findAgent(arg);
	const q = useReview(arg);
	const r = q.data;
	const file = params.f;
	const [tab, setTab] = useState<ReviewTab>(
		REVIEW_TABS.includes(params.t as ReviewTab)
			? (params.t as ReviewTab)
			: "summary",
	);
	const [sheet, setSheet] = useState(false);
	const ready = !!agent && !!r?.pr;
	return (
		<>
			<PageShell
				title={
					file
						? splitPath(file).name
						: r?.pr
							? `PR #${r.pr.number}`
							: "Pull request"
				}
				subtitle={agent?.name}
				route={{ view: "page" as const, name: "pr", arg, params }}
				large={false}
				className="p-kit"
				testId="pr-page"
			>
				{!ready ? (
					<div className="prv-phone">
						<ReviewMissing
							agent={agent}
							r={r}
							error={q.error}
							onRetry={() => q.refetch()}
							onBack={() => navigate({ view: "agent", id: arg })}
						/>
					</div>
				) : file ? (
					<FilePage agent={agent!} r={r!} path={file} thread={params.thread} />
				) : (
					<Overview
						agent={agent!}
						r={r!}
						tab={tab}
						setTab={setTab}
						onReview={() => setSheet(true)}
					/>
				)}
			</PageShell>
			{ready && !file && (
				<ReviewSheet
					key={`${agent!.id}:${r!.pr!.url}`}
					agent={agent!}
					r={r!}
					open={sheet}
					onClose={() => setSheet(false)}
				/>
			)}
		</>
	);
}

export default observer(ReviewPhoneImpl);
