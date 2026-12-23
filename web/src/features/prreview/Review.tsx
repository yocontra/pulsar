import {
	ExternalLinkIcon,
	GitPullRequestIcon,
	LoaderCircleIcon,
	MessageSquarePlusIcon,
} from "lucide-react";
import { type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import type {
	AgentRow,
	GitCheck,
	GitPrReview,
	GitReviewComment,
	GitReviewFile,
	GitReviewParams,
	GitReviewThread,
} from "../../api/types.ts";
import { Counts, StatusMark } from "../../changes/FileList.tsx";
import { splitPath } from "../../changes/model.ts";
import { parsePatch } from "../../changes/patch.ts";
import { ExtLink } from "../../components/ExtLink.tsx";
import { ContentSkeleton } from "../../components/ui/ContentSkeleton.tsx";
import { Btn } from "../../components/ui/kit.tsx";
import { SkeletonText } from "../../components/ui/skeleton.tsx";
import {
	DisabledReason,
	EmptyState,
	ErrorState,
	LoadingRows,
	num,
	SegmentedControl,
} from "../../ds/index.ts";
import { ago } from "../../lib/format.ts";
import { DiffBody, type DiffRow, type DiffSide } from "../../session/Diff.tsx";
import { langForPath, useTokens } from "../../session/highlight.tsx";
import {
	CheckList,
	checksSummary,
	PR_STATE,
	PR_STATE_TONE,
} from "../git/PrCard.tsx";
import { asChanged, threadIndex, useReviewFile, write } from "./data.ts";
import { useReviewNote, useReviewProgress } from "./progress.ts";

export type ReviewTab = "summary" | "files" | "checks";
export const REVIEW_TABS: ReviewTab[] = ["summary", "files", "checks"];
export const REVIEW_TAB_LABEL: Record<ReviewTab, string> = {
	summary: "Summary",
	files: "Files",
	checks: "Checks",
};

const REVIEW: Record<NonNullable<GitPrReview["review"]>, string> = {
	approved: "Approved",
	changes_requested: "Changes requested",
	review_required: "Review required",
};
const VERDICT: Record<NonNullable<GitReviewComment["verdict"]>, string> = {
	approved: "Approved",
	changes_requested: "Requested changes",
	commented: "Commented",
};
const PR_REASON_TEXT: Record<string, string> = {
	no_github: "This branch has no GitHub remote.",
	gh_missing: "gh is not installed on the agent's machine.",
	gh_logged_out: "gh is not logged in on the agent's machine.",
	gh_error: "Couldn't ask GitHub about this branch.",
};

const when = (at: string | null) => {
	const t = at ? Date.parse(at) : Number.NaN;
	return Number.isNaN(t) ? "" : ago(t);
};
const btnCls = (
	mobile: boolean,
	variant: "primary" | "secondary" | "sm" = "secondary",
) =>
	mobile
		? variant === "primary"
			? "m-btn"
			: `m-btn gray${variant === "sm" ? " sm" : ""}`
		: variant === "primary"
			? "ds-btn is-primary"
			: variant === "sm"
				? "ds-btn is-sm"
				: "ds-btn";

const BODY_CLS =
	"m-0 whitespace-pre-wrap [overflow-wrap:anywhere] text-[length:var(--ds-text-secondary)] leading-[1.5] text-foreground";
const EMPTY_CLS =
	"prv-empty m-0 px-5 py-4 text-muted-foreground text-[length:var(--ds-text-secondary)]";
const BY_CLS =
	"flex flex-wrap items-baseline gap-2 m-0 mb-1 text-[length:var(--ds-text-footnote)]";
const WHEN_CLS =
	"text-muted-foreground text-[length:var(--ds-text-caption)] [&_a]:text-inherit";
const FOOT_CLS = "flex flex-wrap gap-2 mt-2.5";

function StaleBanner({
	text,
	action,
	disabled,
	onUse,
}: {
	text: string;
	action: string;
	disabled: boolean;
	onUse: () => void;
}) {
	return (
		<div className="prv-note" role="alert">
			{text}
			<Btn cls="ds-btn is-sm" disabled={disabled} onClick={onUse}>
				{action}
			</Btn>
		</div>
	);
}

export function PrFileHead({
	f,
	showBase,
	extra,
}: {
	f: GitReviewFile;
	showBase?: boolean;
	extra?: ReactNode;
}) {
	const { dir, name } = splitPath(f.path);
	const sub = f.oldPath ? `from ${f.oldPath}` : dir.replace(/\/$/, "");
	return (
		<>
			<StatusMark file={asChanged(f)} />
			<span className="cv-name">
				{showBase && <span className="cv-base">{name}</span>}
				{sub && <span className="cv-dir">{sub}</span>}
			</span>
			{extra}
			<Counts file={asChanged(f)} />
		</>
	);
}

export function Busy({
	busy,
	label,
	children,
}: {
	busy: boolean;
	label: string;
	children: ReactNode;
}) {
	return busy ? (
		<span
			className="inline-flex items-center gap-1.5 h-7 px-2.5 border border-border rounded-lg bg-muted text-(--ds-text-2) text-[length:var(--ds-text-footnote)] [&_svg]:size-3.5"
			role="status"
		>
			<LoaderCircleIcon aria-hidden="true" className="g-spin" />
			{label}
		</span>
	) : (
		children
	);
}

export function PrHead({ r }: { r: GitPrReview }) {
	const pr = r.pr!;
	return (
		<div className="prv-title flex gap-2.5 min-w-0">
			<GitPullRequestIcon
				aria-hidden="true"
				className={`g-pr-ico ${pr.state}`}
			/>
			<div className="min-w-0">
				<h2>
					<ExtLink href={pr.url || null}>
						{pr.title}{" "}
						<span className="text-muted-foreground font-normal whitespace-nowrap">
							<span className="prv-num">#{pr.number}</span>
							{pr.url && <ExternalLinkIcon aria-hidden="true" />}
						</span>
					</ExtLink>
				</h2>
				<p className="flex flex-wrap items-center gap-x-2.5 gap-y-1 mt-1 mb-0 text-[length:var(--ds-text-footnote)] text-(--ds-text-2)">
					<span className={`ds-pill font-semibold ${PR_STATE_TONE[pr.state]}`}>
						{PR_STATE[pr.state]}
					</span>
					{r.author && <span>{r.author}</span>}
					<span className="font-mono text-[length:var(--ds-text-caption)] min-w-0 [overflow-wrap:anywhere]">
						{pr.head} → {pr.base}
					</span>
					{r.review && (
						<span className={`prv-verdict ${r.review}`}>
							{REVIEW[r.review]}
						</span>
					)}
				</p>
			</div>
		</div>
	);
}

export function noPrText(r: GitPrReview): string {
	if (r.message && r.reason) return r.message;
	return (r.reason && PR_REASON_TEXT[r.reason]) || "No PR for this branch.";
}

/**
 * What the page shows in place of a review: the skeleton of the real page, a
 * failed load with a retry, or "no agent" / "no PR" with a way back.
 */
export function ReviewMissing({
	agent,
	r,
	error,
	onRetry,
	onBack,
}: {
	agent: AgentRow | null | undefined;
	r: GitPrReview | undefined;
	error: unknown;
	onRetry: () => unknown;
	onBack: () => void;
}) {
	if (!agent)
		return (
			<EmptyState
				text="This agent is gone."
				action={{ label: "Go to Agents", href: "#/" }}
			/>
		);
	if (r)
		return (
			<EmptyState
				icon={<GitPullRequestIcon />}
				text={noPrText(r)}
				action={{ label: `Back to ${agent.name}`, onClick: onBack }}
			/>
		);
	if (error)
		return (
			<ErrorState
				what="load this pull request"
				error={error}
				onRetry={onRetry}
			/>
		);
	return (
		<div className="prv-loading grid gap-4" data-testid="prv-loading">
			<div className="grid gap-2" aria-hidden="true">
				<SkeletonText w={9} />
				<SkeletonText w={5} />
			</div>
			<LoadingRows rows={3} label="Loading pull request" />
		</div>
	);
}

export function ThreadsTruncated({ r }: { r: GitPrReview }) {
	return r.threadsTruncated ? (
		<p className="prv-note" role="note">
			Not every review thread or comment is shown here.{" "}
			<ExtLink href={r.pr?.url || null}>See them all on GitHub</ExtLink> before
			you approve.
		</p>
	) : null;
}

export function Summary({
	r,
	onFiles,
	onChecks,
}: {
	r: GitPrReview;
	onFiles: () => void;
	onChecks: () => void;
}) {
	const progress = useReviewProgress(r);
	const reviewed = r.files.filter((f) => progress.has(f.path)).length;
	const open = r.threads.filter((t) => !t.resolved).length;
	const sum = checksSummary(r.checks);
	return (
		<div className="prv-overview grid gap-4">
			<ul className="prv-stats m-0 p-0 list-none" aria-label="At a glance">
				<li>
					<Btn cls="prv-stat" onClick={onFiles}>
						<strong className="ds-num">
							{num(r.files.length)}
							{r.truncated ? "+" : ""}
						</strong>
						<span>{r.files.length === 1 ? "file" : "files"}</span>
					</Btn>
				</li>
				<li>
					<Btn cls="prv-stat" onClick={onFiles}>
						<strong className="ds-num">
							{num(open)}
							{r.threadsTruncated ? "+" : ""}
						</strong>
						<span>
							open {open === 1 && !r.threadsTruncated ? "thread" : "threads"}
						</span>
					</Btn>
				</li>
				<li>
					<Btn cls="prv-stat" onClick={onChecks}>
						<strong className={`g-sum ${sum.tone}`}>{sum.text}</strong>
						<span>checks</span>
					</Btn>
				</li>
			</ul>
			{r.files.length > 0 && r.head && (
				<div className="prv-progress">
					<span>
						{reviewed} of {r.files.length} {r.truncated ? "shown " : ""}files
						reviewed
					</span>
					<progress
						aria-label="Files reviewed"
						value={reviewed}
						max={r.files.length}
					/>
				</div>
			)}
			<ThreadsTruncated r={r} />
			<section aria-label="Description" className="prv-sec">
				<h3 className="ds-label-cap mb-1.5">Description</h3>
				<p className={r.body.trim() ? BODY_CLS : EMPTY_CLS}>
					{r.body.trim() ? r.body : "No description."}
				</p>
			</section>
			<section aria-label="Reviews" className="prv-sec">
				<h3 className="ds-label-cap mb-1.5">Reviews</h3>
				{!r.reviews.length ? (
					<p className={EMPTY_CLS}>No reviews yet.</p>
				) : (
					<ul className="grid gap-2 m-0 p-0 list-none">
						{r.reviews.map((c, i) => (
							<li
								key={`${c.author}-${i}`}
								className="px-3 py-2.5 rounded-lg bg-muted"
							>
								<p className={BY_CLS}>
									<strong>{c.author}</strong>
									{c.verdict && (
										<span className={`prv-verdict ${c.verdict}`}>
											{VERDICT[c.verdict]}
										</span>
									)}
									<span className={WHEN_CLS}>{when(c.at)}</span>
								</p>
								{c.body && <p className={BODY_CLS}>{c.body}</p>}
							</li>
						))}
					</ul>
				)}
			</section>
			{r.message && (
				<p className="m-0 text-[length:var(--ds-text-footnote)] text-(--ds-text-2)">
					{r.message}
				</p>
			)}
		</div>
	);
}

export function Checks({ checks }: { checks: GitCheck[] }) {
	if (!checks.length) return <EmptyState text="No checks reported." />;
	const rank = { fail: 0, pending: 1, pass: 2, skipped: 3 };
	return (
		<CheckList
			checks={[...checks].sort((a, b) => rank[a.state] - rank[b.state])}
			className="grid gap-2 m-0 p-0 list-none text-[length:var(--ds-text-secondary)]"
		/>
	);
}

export function TextBox({
	label,
	send,
	placeholder,
	onSend,
	controlled,
	onCancel,
	onSent = onCancel,
	blocked = false,
	focus = true,
	mobile,
}: {
	label: string;
	send: string;
	placeholder: string;
	onSend: (text: string) => Promise<boolean>;
	controlled?: { value: string; update: (v: string) => void };
	onCancel: () => void;
	onSent?: () => void;
	blocked?: boolean;
	focus?: boolean;
	mobile: boolean;
}) {
	const [local, setLocal] = useState("");
	const text = controlled?.value ?? local;
	const setText = controlled?.update ?? setLocal;
	const [busy, setBusy] = useState(false);
	return (
		<div className="prv-box max-w-[760px]">
			<textarea
				className={mobile ? "g-textarea" : "d-input g-textarea"}
				aria-label={label}
				placeholder={placeholder}
				value={text}
				rows={3}
				disabled={busy}
				// biome-ignore lint/a11y/noAutofocus: opened by the operator's tap
				autoFocus={focus}
				onChange={(e) => setText(e.currentTarget.value)}
				onKeyDown={(e) => e.key === "Escape" && onCancel()}
			/>
			<div className={`prv-box-foot ${FOOT_CLS} justify-end`}>
				<Btn
					cls={mobile ? "m-btn gray" : "ds-btn is-sm"}
					onClick={onCancel}
					disabled={busy}
				>
					Cancel
				</Btn>
				<Busy busy={busy} label="Sending…">
					<Btn
						cls={mobile ? "m-btn" : "ds-btn is-sm is-primary"}
						disabled={blocked || !text.trim()}
						title={text.trim() ? undefined : "Write something first."}
						onClick={async () => {
							setBusy(true);
							const ok = await onSend(text);
							setBusy(false);
							if (ok) onSent();
						}}
					>
						{send}
					</Btn>
				</Busy>
			</div>
		</div>
	);
}

export function Thread({
	agentId,
	r,
	t,
	mobile,
	apart = false,
}: {
	agentId: string;
	r: GitPrReview;
	t: GitReviewThread;
	mobile: boolean;
	apart?: boolean;
}) {
	const [shown, setShown] = useState(!t.resolved);
	const [replying, setReplying] = useState(false);
	const [busy, setBusy] = useState(false);
	const number = r.pr!.number;
	const [reply, setReply] = useReviewNote(r, ["reply", t.id], {
		head: r.head,
		text: "",
	});
	const stale = !!reply.text && reply.head !== r.head;
	const first = t.comments[0];
	return (
		<section
			className={`prv-thread max-w-[760px] px-3.5 py-3 border border-border rounded-[10px] shadow-(--ds-shadow-xs,0_1px_2px_rgba(0,0,0,0.04)) text-foreground ${t.resolved ? "bg-muted" : "bg-card"}`}
			aria-label={`Thread by ${first?.author ?? "someone"}${t.resolved ? ", resolved" : ""}`}
			data-review-thread={t.id}
			tabIndex={-1}
		>
			<header className="flex flex-wrap items-center gap-2 text-xs empty:hidden [&+ul]:mt-2">
				{t.outdated && <span className="ds-pill">Outdated</span>}
				{t.resolved && <span className="ds-pill ds-tone-ok">Resolved</span>}
				{t.line === null && t.originalLine ? (
					<span className={WHEN_CLS}>was line {t.originalLine}</span>
				) : (
					apart &&
					t.line && (
						<span className={WHEN_CLS}>
							{t.side === "LEFT" ? "Old line" : "Line"} {t.line}
						</span>
					)
				)}
				{t.resolved && (
					<Btn
						cls="g-link"
						aria-expanded={shown}
						onClick={() => setShown(!shown)}
					>
						{shown
							? "Hide"
							: `Show ${t.comments.length === 1 ? "comment" : `${t.comments.length} comments`}`}
					</Btn>
				)}
			</header>
			{shown && (
				<>
					<ul className="grid gap-2 m-0 p-0 list-none">
						{t.comments.map((c) => (
							<li key={c.id} className="prv-comment">
								<p className={BY_CLS}>
									<strong>{c.author}</strong>
									<span className={WHEN_CLS}>
										<ExtLink href={c.url}>{when(c.at) || "link"}</ExtLink>
									</span>
								</p>
								<p className={BODY_CLS}>{c.body}</p>
							</li>
						))}
					</ul>
					{t.moreComments ? (
						<p className="m-0 text-[length:var(--ds-text-footnote)] text-(--ds-text-2)">
							<ExtLink href={first?.url ?? null}>
								{t.moreComments} more{" "}
								{t.moreComments === 1 ? "comment" : "comments"} on GitHub
							</ExtLink>
						</p>
					) : null}
					{replying ? (
						<>
							{stale && (
								<StaleBanner
									text="Read the updated thread before using your reply."
									action="Use reply on this revision"
									disabled={!r.head}
									onUse={() => setReply({ ...reply, head: r.head })}
								/>
							)}
							<TextBox
								label="Reply"
								send="Reply"
								placeholder="Write a reply…"
								mobile={mobile}
								onCancel={() => setReplying(false)}
								controlled={{
									value: reply.text,
									update: (text) =>
										setReply({ head: stale ? reply.head : r.head, text }),
								}}
								blocked={stale || !r.head || !t.canReply}
								onSent={() => {
									setReply({ head: r.head, text: "" }, reply);
									setReplying(false);
								}}
								onSend={(body) =>
									write(agentId, "reply", { number, thread: t.id, body })
								}
							/>
						</>
					) : (
						<div className={`prv-thread-foot ${FOOT_CLS}`}>
							<Btn
								cls={btnCls(mobile, "sm")}
								disabled={!t.canReply}
								title={
									t.canReply ? undefined : "You can't reply in this thread."
								}
								onClick={() => setReplying(true)}
							>
								{reply.text ? "Resume reply" : "Reply"}
							</Btn>
							<Busy
								busy={busy}
								label={t.resolved ? "Reopening…" : "Resolving…"}
							>
								<Btn
									cls={btnCls(mobile, "sm")}
									disabled={!t.canResolve}
									title={
										t.canResolve
											? undefined
											: "Only people with write access can resolve threads."
									}
									onClick={async () => {
										setBusy(true);
										await write(agentId, "resolve", {
											number,
											thread: t.id,
											resolved: !t.resolved,
										});
										setBusy(false);
									}}
								>
									{t.resolved ? "Reopen" : "Resolve"}
								</Btn>
							</Busy>
						</div>
					)}
				</>
			)}
		</section>
	);
}

export function FileReview({
	agent,
	r,
	file,
	layout,
	mobile,
	thread,
}: {
	agent: AgentRow;
	r: GitPrReview;
	file: GitReviewFile;
	layout: "split" | "unified";
	mobile: boolean;
	thread?: string;
}) {
	const q = useReviewFile(agent.id, r.head, file);
	const threads = useMemo(
		() => threadIndex(r.threads).get(file.path),
		[r.threads, file.path],
	);
	const progress = useReviewProgress(r);
	const [note, setNote] = useReviewNote(r, ["line", file.path], {
		head: "",
		anchor: "",
		text: "",
	});
	const [focusAnchor, setFocusAnchor] = useState<string | null>(null);
	const root = useRef<HTMLDivElement>(null);
	useEffect(() => {
		if (!thread || !root.current) return;
		const target = root.current.querySelector<HTMLElement>(
			`[data-review-thread="${CSS.escape(thread)}"]`,
		);
		target?.scrollIntoView({ block: "center" });
		target?.focus({ preventScroll: true });
	}, [thread, q.data, q.error]);

	const setDraft = (anchor: string | null) =>
		setNote({
			head: anchor ? (r.head ?? "") : note.head,
			anchor: anchor ?? "",
			text: note.text,
		});
	const number = r.pr!.number;
	const patch = q.data?.patch;
	const parsed = useMemo(
		() => (patch != null ? parsePatch(patch) : null),
		[patch],
	);
	const draft =
		note.head === r.head &&
		parsed?.items.some(
			(row) =>
				"sign" in row &&
				(note.anchor === `LEFT:${row.oldLine}` ||
					note.anchor === `RIGHT:${row.newLine}`),
		)
			? note.anchor
			: null;
	const needsAnchor =
		!!note.text &&
		!draft &&
		(note.head !== r.head ||
			q.isSuccess ||
			q.isError ||
			!note.anchor ||
			file.binary ||
			file.tooLarge);
	const shown =
		file.binary || file.tooLarge || patch === null || !!parsed || !!q.error;
	const loose = useMemo(() => {
		const out = [...(threads?.loose ?? [])];
		if (!threads || !shown) return out;
		const rows = new Set<string>();
		for (const it of parsed?.items ?? [])
			if ("sign" in it) {
				if (it.oldLine) rows.add(`LEFT:${it.oldLine}`);
				if (it.newLine) rows.add(`RIGHT:${it.newLine}`);
			}
		for (const [k, list] of threads.at) if (!rows.has(k)) out.push(...list);
		return out;
	}, [threads, parsed, shown]);

	let body: ReactNode;
	if (file.binary)
		body = <p className="cv-placeholder">Binary file, not shown.</p>;
	else if (file.tooLarge)
		body = <p className="cv-placeholder">Open this large diff on GitHub.</p>;
	else if (q.data && patch === null)
		body = <p className="cv-placeholder">No line changes to show.</p>;
	else if (parsed)
		body = (
			<ReviewPatch
				p={parsed}
				path={file.path}
				layout={layout}
				extras={{
					gutter: (row, side) => {
						const line = side === "LEFT" ? row.oldLine : row.newLine;
						if (!line || !r.head) return null;
						return (
							<button
								type="button"
								className="prv-add"
								aria-label={`Comment on ${side === "LEFT" ? "old " : ""}line ${line}`}
								title="Comment on this line"
								onClick={() => {
									const anchor = `${side}:${line}`;
									setFocusAnchor(anchor);
									setDraft(anchor);
								}}
							>
								<MessageSquarePlusIcon aria-hidden="true" />
							</button>
						);
					},
					after: (row, side) => {
						const line = side === "LEFT" ? row.oldLine : row.newLine;
						if (!line) return null;
						const k = `${side}:${line}`;
						const here = threads?.at.get(k) ?? [];
						const box = draft === k;
						if (!here.length && !box) return null;
						return (
							<div
								key={k}
								className="prv-at-line grid gap-2 px-3 py-2 bg-card border-y border-border"
							>
								{here.map((t) => (
									<Thread
										key={t.id}
										agentId={agent.id}
										r={r}
										t={t}
										mobile={mobile}
									/>
								))}
								{box && (
									<TextBox
										label="New comment"
										focus={focusAnchor === k}
										controlled={{
											value: note.text,
											update: (text) => setNote({ ...note, text }),
										}}
										send="Comment"
										placeholder="Leave a comment…"
										mobile={mobile}
										onCancel={() => {
											setFocusAnchor(null);
											setDraft(null);
										}}
										onSent={() =>
											setNote(
												{ head: r.head ?? "", anchor: "", text: "" },
												note,
											)
										}
										onSend={(body) =>
											write(agent.id, "comment", {
												number,
												head: r.head!,
												path: file.path,
												line,
												side,
												body,
											})
										}
									/>
								)}
							</div>
						);
					},
				}}
			/>
		);
	else if (q.error)
		body = <p className="cv-placeholder">Couldn't load this diff.</p>;
	else body = <ContentSkeleton layout="code" label="Loading diff" />;

	return (
		<div className="prv-file-body" ref={root}>
			{r.head && (
				<Btn
					cls="ds-btn is-sm"
					aria-pressed={progress.has(file.path)}
					onClick={() => progress.toggle(file.path)}
				>
					{progress.has(file.path) ? "Reviewed" : "Mark reviewed"}
				</Btn>
			)}
			{needsAnchor && (
				<div className="prv-note" role="status">
					<strong>
						{note.head !== r.head
							? "Choose a line in the updated PR for your saved comment."
							: "Choose a line to resume your saved comment."}
					</strong>
					<p>{note.text}</p>
				</div>
			)}
			{mobile && parsed && r.head && (
				<p className="m-0 px-4 py-1.5 text-[length:var(--ds-text-secondary)] text-muted-foreground">
					Tap a line number to comment.
				</p>
			)}
			{loose.length > 0 && (
				<div className="prv-loose grid gap-2 p-2 border-b border-border bg-muted">
					{loose.map((t) => (
						<Thread
							key={t.id}
							agentId={agent.id}
							r={r}
							t={t}
							mobile={mobile}
							apart
						/>
					))}
				</div>
			)}
			{body}
		</div>
	);
}

function ReviewPatch({
	p,
	path,
	layout,
	extras,
}: {
	p: ReturnType<typeof parsePatch>;
	path: string;
	layout: "split" | "unified";
	extras: {
		gutter: (r: DiffRow, side: DiffSide) => ReactNode;
		after: (r: DiffRow, side: DiffSide) => ReactNode;
	};
}) {
	const lang = langForPath(path);
	const A = useTokens(p.before, p.before ? lang : null);
	const B = useTokens(p.after, p.after ? lang : null);
	if (p.hunks === 0) return <p className="cv-placeholder">Nothing to show.</p>;
	return (
		<DiffBody
			items={p.items}
			A={A}
			B={B}
			layout={layout}
			numbers
			extras={extras}
			className="cv-diff prv-diff"
		/>
	);
}

const EVENTS: {
	event: GitReviewParams["event"];
	label: string;
	hint: string;
}[] = [
	{ event: "comment", label: "Comment", hint: "Feedback without a verdict." },
	{ event: "approve", label: "Approve", hint: "Ready to merge." },
	{
		event: "request_changes",
		label: "Request changes",
		hint: "Must be addressed before merging.",
	},
];

export type ReviewDraft = Pick<GitReviewParams, "event" | "body"> & {
	head: string | null;
};
export const EMPTY_REVIEW_DRAFT = {
	event: "comment",
	body: "",
	head: null,
} satisfies ReviewDraft;

export function ReviewForm({
	agentId,
	r,
	mobile,
	onDone,
	draft,
	onDraft,
}: {
	agentId: string;
	r: GitPrReview;
	mobile: boolean;
	onDone: () => void;
	draft: ReviewDraft;
	onDraft: (draft: ReviewDraft, expected?: ReviewDraft) => void;
}) {
	const [target, setTarget] = useState(() => ({
		number: r.pr!.number,
		url: r.pr!.url,
		head: r.head,
	}));
	const { event, body } = draft;
	const [busy, setBusy] = useState(false);
	const stale =
		r.pr?.url !== target.url ||
		r.head !== target.head ||
		(!!draft.head && draft.head !== r.head);
	const own = r.ownPr;
	const needsText = event !== "approve" && !body.trim();
	return (
		<div className={`prv-form grid gap-3${mobile ? " mobile" : ""}`}>
			{stale && (
				<StaleBanner
					text="The pull request changed — review the new code before submitting."
					action="Use draft on this revision"
					disabled={!r.head || busy}
					onUse={() => {
						setTarget({ head: r.head, url: r.pr!.url, number: r.pr!.number });
						onDraft({ ...draft, head: r.head });
					}}
				/>
			)}
			{!target.head && (
				<p className="prv-note" role="status">
					The commit to review is unavailable.
				</p>
			)}
			<textarea
				className={mobile ? "g-textarea" : "d-input g-textarea"}
				aria-label="Review summary"
				placeholder="Leave a summary…"
				value={body}
				rows={mobile ? 5 : 4}
				disabled={busy}
				onChange={(e) =>
					onDraft({
						...draft,
						head: draft.head ?? target.head,
						body: e.currentTarget.value,
					})
				}
			/>
			<div className="grid gap-1.5 min-w-0">
				<SegmentedControl
					label="Verdict"
					full
					value={event}
					options={EVENTS.map((e) => ({
						value: e.event,
						label: e.label,
						disabled: busy || (own && e.event !== "comment"),
					}))}
					onChange={(next) =>
						onDraft({ ...draft, head: draft.head ?? target.head, event: next })
					}
				/>
				<p className="prv-hint m-0">
					{EVENTS.find((e) => e.event === event)?.hint}
					{own && " You can't approve or request changes on your own PR."}
				</p>
			</div>
			<div
				className={
					mobile
						? "flex gap-2 justify-end flex-wrap [&>*]:flex-auto [&>*]:whitespace-nowrap"
						: "d-pop-foot"
				}
			>
				<Btn cls={btnCls(mobile)} onClick={onDone} disabled={busy}>
					Cancel
				</Btn>
				<Busy busy={busy} label="Submitting…">
					<DisabledReason
						reason={
							needsText &&
							(event === "request_changes"
								? "Write a summary to request changes."
								: "Write a summary to comment.")
						}
					>
						{(describedBy) => (
							<Btn
								cls={btnCls(mobile, "primary")}
								disabled={
									needsText ||
									stale ||
									!target.head ||
									(own && event !== "comment")
								}
								aria-describedby={describedBy}
								onClick={async () => {
									if (!target.head || stale) return;
									setBusy(true);
									const ok = await write(agentId, "review", {
										number: target.number,
										head: target.head,
										event,
										body,
									});
									setBusy(false);
									if (ok) {
										onDraft(EMPTY_REVIEW_DRAFT, draft);
										onDone();
									}
								}}
							>
								Submit review
							</Btn>
						)}
					</DisabledReason>
				</Busy>
			</div>
		</div>
	);
}
