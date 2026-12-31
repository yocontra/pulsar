import {
	CheckIcon,
	CircleDotIcon,
	CircleIcon,
	ExternalLinkIcon,
	FileDiffIcon,
	FolderGitIcon,
	GitMergeIcon,
	GitPullRequestIcon,
	LoaderIcon,
	MessageSquareIcon,
	XIcon,
} from "lucide-react";
import { useId, useState } from "react";
import { api, ProveCancelled } from "../../api/client.ts";
import type {
	AgentRow,
	GitCheck,
	GitMergeParams,
	GitMergeResult,
	GitPr,
	GitPrDetails,
} from "../../api/types.ts";
import { ExtLink } from "../../components/ExtLink.tsx";
import {
	apiErrorText,
	ErrorState,
	LoadingRows,
	Select,
} from "../../ds/index.ts";
import { ContentSkeleton } from "../../ds/ui/ContentSkeleton.tsx";
import { Btn } from "../../ds/ui/kit.tsx";
import { openDraft } from "../../lib/draft-seed.ts";
import { navigate } from "../../lib/router.ts";
import { can } from "../../lib/store.ts";
import { toast } from "../../lib/toast.ts";
import { fixRequest } from "./model.ts";
import { refreshGit, usePrDetails } from "./run.ts";

export const PR_STATE: Record<GitPr["state"], string> = {
	open: "Open",
	draft: "Draft",
	merged: "Merged",
	closed: "Closed",
};
export const PR_STATE_TONE: Record<GitPr["state"], string> = {
	open: "ds-tone-ok",
	draft: "",
	merged: "ds-tone-peer",
	closed: "ds-tone-danger",
};
const CHECK_ICON: Record<GitCheck["state"], typeof CheckIcon> = {
	pass: CheckIcon,
	fail: XIcon,
	pending: LoaderIcon,
	skipped: CircleIcon,
};
const REVIEW: Record<NonNullable<GitPrDetails["review"]>, string> = {
	approved: "Approved",
	changes_requested: "Changes requested",
	review_required: "Review required",
};
export const MOBILE_FOOT_CLS =
	"flex gap-2 justify-end flex-wrap [&>*]:flex-auto [&>*]:min-w-0 [&>*]:max-w-full [&>*]:[overflow-wrap:anywhere]";
export const GitStat = ({
	added,
	removed,
}: {
	added: number;
	removed: number;
}) => (
	<span className="g-stat">
		<span className="g-add">+{added}</span>
		<span className="g-del">−{removed}</span>
	</span>
);

export function CheckList({
	checks,
	className = "grid gap-1 m-0 p-0 list-none",
	showTitle = false,
}: {
	checks: GitCheck[];
	className?: string;
	showTitle?: boolean;
}) {
	return (
		<ul className={className}>
			{checks.map((c, i) => {
				const Icon = CHECK_ICON[c.state];
				return (
					<li key={`${c.name}-${i}`} className={`g-check ${c.state}`}>
						<Icon aria-label={c.state} />
						<ExtLink href={c.url}>
							<span title={showTitle ? `${c.name}: ${c.state}` : undefined}>
								{c.name}
							</span>
						</ExtLink>
						{c.workflow && <span className="g-check-wf">{c.workflow}</span>}
					</li>
				);
			})}
		</ul>
	);
}

export function checksSummary(checks: GitCheck[]): {
	text: string;
	tone: "fail" | "pending" | "pass" | "none";
} {
	if (!checks.length) return { text: "No checks reported", tone: "none" };
	const fail = checks.filter((c) => c.state === "fail").length;
	if (fail) return { text: `${fail} failing`, tone: "fail" };
	const pending = checks.filter((c) => c.state === "pending").length;
	if (pending) return { text: `${pending} pending`, tone: "pending" };
	return {
		text: checks.length === 1 ? "Check passed" : `All ${checks.length} passed`,
		tone: "pass",
	};
}

export function PrCard({
	agent,
	fallback,
	mobile,
	onAsk,
	onReview,
}: {
	agent: AgentRow;
	fallback: GitPr | null;
	mobile: boolean;
	onAsk: (text: string) => void;
	onReview?: () => void;
}) {
	const q = usePrDetails(agent.id, true);
	const read = q.data;
	// Without a PR the lists are empty because the read failed, not because
	// GitHub has no checks. The card then shows the PR of the git status.
	const d = read?.pr ? read : undefined;
	const pr = d?.pr ?? fallback;
	const [mergeOpen, setMergeOpen] = useState(false);
	const [method, setMethod] = useState<"squash" | "merge" | "rebase">("squash");
	const [deleteBranch, setDeleteBranch] = useState(true);
	const [removeWorktree, setRemoveWorktree] = useState(false);
	const [merging, setMerging] = useState(false);
	const whyId = useId();
	if (!pr && q.isLoading)
		return <ContentSkeleton label="Loading pull request" />;
	if (!pr && q.isError)
		return (
			<ErrorState
				what="load the pull request"
				error={q.error}
				onRetry={() => q.refetch()}
			/>
		);
	if (!pr)
		return (
			<div className="ds-card grid gap-3 px-3.5 py-3 text-[length:var(--ds-text-secondary)] text-[var(--ds-text)]">
				<p className="m-0 text-[var(--ds-text-3)] text-[length:var(--ds-text-footnote)]">
					{read?.message ?? "No PR for this branch."}
				</p>
			</div>
		);
	const sum = d ? checksSummary(d.checks) : null;
	const text = d ? fixRequest(d) : "";
	const canAsk =
		!!d && (d.checks.some((c) => c.state === "fail") || d.comments.length > 0);

	async function runMerge() {
		if (merging) return;
		setMerging(true);
		const params: GitMergeParams = { method, deleteBranch, removeWorktree };
		try {
			const res = await api.gitAct<GitMergeResult>(agent.id, "merge", params);
			setMergeOpen(false);
			refreshGit(agent.id);
			void toast(
				res.message,
				res.problem
					? { tone: "warning", description: res.problem }
					: { tone: "success" },
			);
		} catch (e) {
			if (!(e instanceof ProveCancelled))
				void toast("Merge failed", {
					tone: "error",
					description: apiErrorText(e, "merge the pull request"),
				});
		} finally {
			setMerging(false);
		}
	}

	const footCls = mobile ? "m-btn gray wide" : "ds-btn is-sm";
	return (
		<div
			className={`ds-card grid gap-3 min-w-0 px-3.5 py-3 text-[length:var(--ds-text-secondary)] text-[var(--ds-text)]${mobile ? " mobile" : ""}`}
		>
			<div className="flex gap-2.5">
				<GitPullRequestIcon
					aria-hidden="true"
					className={`g-pr-ico size-[18px] mt-0.5 flex-none ${pr.state}`}
				/>
				<div className="g-pr-title grid gap-[3px] min-w-0">
					<ExtLink href={pr.url || null}>
						<span className="ds-muted">#{pr.number}</span> {pr.title}
						{pr.url && <ExternalLinkIcon aria-hidden="true" />}
					</ExtLink>
					<span className="ds-muted text-[length:var(--ds-text-caption)] [overflow-wrap:anywhere]">
						<span
							className={`ds-pill font-semibold mr-1.5 ${PR_STATE_TONE[pr.state]}`}
						>
							{PR_STATE[pr.state]}
						</span>
						{pr.head} → {pr.base}
						{d?.review && <span> · {REVIEW[d.review]}</span>}
					</span>
				</div>
			</div>
			<section aria-label="Checks">
				<h3 className="flex items-center gap-2 mb-1.5 text-[length:var(--ds-text-caption)] font-semibold text-[var(--ds-text-2)]">
					Checks{" "}
					{sum && <span className={`g-sum ${sum.tone}`}>{sum.text}</span>}
				</h3>
				{!d && q.isError ? (
					<ErrorState
						inline
						what="load checks"
						error={q.error}
						onRetry={() => q.refetch()}
					/>
				) : !d && read ? (
					<div className="ds-state is-inline" data-state="error" role="alert">
						<p className="ds-state-text">
							Couldn't load the checks. {read.message}
						</p>
						<button
							type="button"
							className="ds-btn"
							disabled={q.isFetching}
							onClick={() => void q.refetch()}
						>
							Try again
						</button>
					</div>
				) : !d ? (
					<LoadingRows rows={2} label="Loading checks" />
				) : !d.checks.length ? (
					<p className="m-0 ds-muted text-[length:var(--ds-text-footnote)]">
						No checks reported
					</p>
				) : (
					<CheckList checks={d.checks} showTitle />
				)}
			</section>
			{d && d.comments.length > 0 && (
				<section aria-label="Review comments">
					<h3 className="flex items-center gap-2 mb-1.5 text-[length:var(--ds-text-caption)] font-semibold text-[var(--ds-text-2)]">
						Review comments{" "}
						<span className="g-sum none">{d.comments.length}</span>
					</h3>
					<ul className="grid gap-1 m-0 p-0 list-none">
						{d.comments.map((c, i) => (
							<li
								key={`${c.author}-${i}`}
								className="g-comment p-2 rounded-lg bg-[var(--ds-surface-2)]"
							>
								<div className="flex flex-wrap items-center gap-1.5 min-w-0 text-[length:var(--ds-text-caption)]">
									<MessageSquareIcon
										className="size-[13px] ds-muted"
										aria-hidden="true"
									/>
									<strong>{c.author}</strong>
									{c.path && (
										<span className="min-w-0 font-mono text-[length:var(--ds-text-caption)] ds-muted break-all">
											{c.path}
											{c.line ? `:${c.line}` : ""}
										</span>
									)}
									{c.verdict === "changes_requested" && (
										<span className="ds-pill ds-tone-danger font-semibold">
											Changes requested
										</span>
									)}
								</div>
								{c.body && (
									<p className="mt-1 mb-0 whitespace-pre-wrap break-words max-h-[9em] overflow-hidden text-[length:var(--ds-text-footnote)] text-[var(--ds-text-2)]">
										{c.body}
									</p>
								)}
							</li>
						))}
					</ul>
				</section>
			)}
			{mergeOpen && (
				<div
					className="grid gap-2 px-3 py-2.5 border border-[var(--ds-border)] rounded-[var(--ds-radius-md)] bg-[var(--ds-surface-2)] text-[length:var(--ds-text-footnote)]"
					role="region"
					aria-label="Merge options"
				>
					<div className="flex items-center justify-between gap-2">
						<label htmlFor={`g-merge-m-${mobile ? "p" : "d"}`}>Method</label>
						<Select
							id={`g-merge-m-${mobile ? "p" : "d"}`}
							value={method}
							onChange={(e) =>
								setMethod(
									e.currentTarget.value as "squash" | "merge" | "rebase",
								)
							}
						>
							<option value="squash">Squash &amp; merge</option>
							<option value="merge">Merge commit</option>
							<option value="rebase">Rebase &amp; merge</option>
						</Select>
					</div>
					{(
						[
							[deleteBranch, setDeleteBranch, "Delete branch after merge"],
							[removeWorktree, setRemoveWorktree, "Remove linked worktree"],
						] as const
					).map(([checked, set, label]) => (
						<label
							key={label}
							className="g-opt flex items-center gap-2 min-h-[var(--ds-hit)] text-[var(--ds-text-2)]"
						>
							<input
								type="checkbox"
								checked={checked}
								onChange={(e) => set(e.currentTarget.checked)}
							/>{" "}
							{label}
						</label>
					))}
					<div className="g-merge-actions flex items-center justify-end gap-2 flex-wrap">
						<button
							type="button"
							className={mobile ? "m-btn gray" : "ds-btn is-sm"}
							disabled={merging}
							onClick={() => setMergeOpen(false)}
						>
							Cancel
						</button>
						<button
							type="button"
							className={mobile ? "m-btn" : "ds-btn is-sm is-primary"}
							disabled={merging}
							onClick={() => void runMerge()}
						>
							{merging ? "Merging…" : "Confirm merge"}
						</button>
					</div>
				</div>
			)}
			<div className="g-pr-foot">
				{pr.state === "open" && can("git") && (
					<button
						type="button"
						className={footCls}
						aria-expanded={mergeOpen}
						onClick={() => setMergeOpen((v) => !v)}
					>
						<GitMergeIcon aria-hidden="true" />
						Merge…
					</button>
				)}
				{can("launch") && (
					<button
						type="button"
						className={footCls}
						onClick={() => {
							onReview?.();
							openDraft({
								machine: agent.machine,
								cwd: agent.cwd ?? undefined,
								workspace: "worktree",
								prompt: `Follow up on PR #${pr.number}: ${pr.title}${pr.url ? `\n${pr.url}` : ""}`,
							});
						}}
					>
						<FolderGitIcon aria-hidden="true" />
						Start agent in worktree
					</button>
				)}
				{can("prreview") && (
					<button
						type="button"
						className={footCls}
						onClick={() => {
							onReview?.();
							navigate({ view: "page", name: "pr", arg: agent.id });
						}}
					>
						<FileDiffIcon aria-hidden="true" />
						Review
					</button>
				)}
				<button
					type="button"
					className={mobile ? "m-btn tinted wide" : "ds-btn is-sm"}
					disabled={!canAsk}
					aria-describedby={!canAsk && d ? whyId : undefined}
					onClick={() => onAsk(text)}
				>
					<CircleDotIcon aria-hidden="true" />
					<span className="truncate">Ask {agent.name} to fix</span>
				</button>
			</div>
			{!canAsk && d && (
				<p
					id={whyId}
					className="m-0 text-right text-[length:var(--ds-text-caption)] text-[var(--ds-text-3)]"
				>
					Nothing to fix: no failing checks or comments.
				</p>
			)}
		</div>
	);
}

export async function sendFix(agent: AgentRow, body: string): Promise<boolean> {
	const data = await import("../../data/index.ts");
	try {
		const r = await data.sendMessage({
			req: { ids: [agent.id], body, clientId: data.newClientId() },
			agentId: agent.id,
		});
		if (r.drift || r.reconfirm) {
			void toast(`Not sent to ${agent.name}`, {
				tone: "warning",
				description: "Check the new recipients and try again.",
			});
			return false;
		}
		void toast(`Asked ${agent.name} to fix`, { tone: "success" });
		return true;
	} catch (e) {
		const { ProveCancelled } = await import("../../api/client.ts");
		if (e instanceof ProveCancelled) return false;
		void toast("Message not sent", {
			tone: "error",
			description: apiErrorText(e, `send the message to ${agent.name}`),
		});
		return false;
	}
}

export function AskFixForm({
	agent,
	initial,
	mobile,
	onDone,
}: {
	agent: AgentRow;
	initial: string;
	mobile: boolean;
	onDone: () => void;
}) {
	const [text, setText] = useState(initial);
	const [sending, setSending] = useState(false);
	return (
		<div className={`g-ask grid gap-2.5${mobile ? " mobile" : ""}`}>
			<p className="m-0 text-[var(--ds-text-2)] text-[length:var(--ds-text-footnote)]">
				This sends the PR's failing checks and review comments to {agent.name}.
				Review comments come from GitHub: read them before you send.
			</p>
			<textarea
				className={mobile ? "g-textarea" : "d-input g-textarea"}
				aria-label="Message"
				value={text}
				onChange={(e) => setText(e.currentTarget.value)}
				rows={mobile ? 8 : 10}
			/>
			<div className={mobile ? MOBILE_FOOT_CLS : "d-pop-foot"}>
				<Btn cls={mobile ? "m-btn gray" : "ds-btn"} onClick={onDone}>
					Cancel
				</Btn>
				<Btn
					cls={mobile ? "m-btn" : "ds-btn is-primary"}
					disabled={!text.trim() || sending}
					onClick={async () => {
						setSending(true);
						const ok = await sendFix(agent, text.trim());
						setSending(false);
						if (ok) onDone();
					}}
				>
					{sending ? "Sending…" : `Send to ${agent.name}`}
				</Btn>
			</div>
		</div>
	);
}
