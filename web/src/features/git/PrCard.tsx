/**
 * A PR's card: state, review verdict, checks, review comments, a link and
 * "Ask {agent} to fix". Text from GitHub is shown as plain text and only
 * sent to the agent after the operator reads and confirms it.
 */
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
import { useState } from "react";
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
import { navigate } from "../../lib/router.ts";
import { can } from "../../lib/store.ts";
import { toast } from "../../lib/toast.ts";
import { openDraft } from "../launch/open.ts";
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
	merged: "ds-tone-accent",
	closed: "ds-tone-danger",
};

const CHECK_ICON: Record<GitCheck["state"], typeof CheckIcon> = {
	pass: CheckIcon,
	fail: XIcon,
	pending: LoaderIcon,
	skipped: CircleIcon,
};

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

/** "2 failing", "3 pending", "All 5 passed". */
export function checksSummary(checks: GitCheck[]): {
	text: string;
	tone: "fail" | "pending" | "pass" | "none";
} {
	if (checks.length === 0) return { text: "No checks reported", tone: "none" };
	const fail = checks.filter((c) => c.state === "fail").length;
	const pending = checks.filter((c) => c.state === "pending").length;
	if (fail) return { text: `${fail} failing`, tone: "fail" };
	if (pending) return { text: `${pending} pending`, tone: "pending" };
	return {
		text: checks.length === 1 ? "Check passed" : `All ${checks.length} passed`,
		tone: "pass",
	};
}

const REVIEW: Record<NonNullable<GitPrDetails["review"]>, string> = {
	approved: "Approved",
	changes_requested: "Changes requested",
	review_required: "Review required",
};

export function PrCard({
	agent,
	fallback,
	mobile,
	onAsk,
	onReview,
}: {
	agent: AgentRow;
	/** The PR from the status, shown while the details load. */
	fallback: GitPr | null;
	mobile: boolean;
	/** Opens the confirm for "Ask {agent} to fix" with this text. */
	onAsk: (text: string) => void;
	/** Closes what holds the card before "Review" opens the review page. */
	onReview?: () => void;
}) {
	const q = usePrDetails(agent.id, true);
	const d = q.data;
	const pr = d?.pr ?? fallback;
	const [mergeOpen, setMergeOpen] = useState(false);
	const [method, setMethod] = useState<"squash" | "merge" | "rebase">("squash");
	const [deleteBranch, setDeleteBranch] = useState(true);
	const [removeWorktree, setRemoveWorktree] = useState(false);
	const [merging, setMerging] = useState(false);
	if (!pr)
		return (
			<div className="ds-card grid gap-3 px-3.5 py-3 text-[13px] text-[var(--ds-text)]">
				<p className="m-0 text-[var(--ds-text-3)] text-[12.5px]">
					{q.isLoading ? "Loading…" : (d?.message ?? "No PR for this branch.")}
				</p>
			</div>
		);
	const sum = d ? checksSummary(d.checks) : null;
	const text = d ? fixRequest(d) : "";
	const canAsk =
		!!d && (d.checks.some((c) => c.state === "fail") || d.comments.length > 0);
	const canMerge = pr.state === "open" && can("git");

	async function runMerge() {
		if (merging) return;
		setMerging(true);
		const params: GitMergeParams = {
			method,
			deleteBranch,
			removeWorktree,
		};
		try {
			const res = await api.gitAct<GitMergeResult>(agent.id, "merge", params);
			setMergeOpen(false);
			refreshGit(agent.id);
			void toast(res.message, { tone: "success" });
		} catch (e) {
			if (e instanceof ProveCancelled) return;
			void toast("Merge failed", {
				tone: "error",
				description: e instanceof Error ? e.message : String(e),
			});
		} finally {
			setMerging(false);
		}
	}
	return (
		<div
			className={`ds-card grid gap-3 px-3.5 py-3 text-[13px] text-[var(--ds-text)]${mobile ? " mobile" : ""}`}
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
					<span className="ds-muted text-xs">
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
				<h3 className="flex items-center gap-2 mb-1.5 text-xs font-semibold text-[var(--ds-text-2)]">
					Checks
					{sum && <span className={`g-sum ${sum.tone}`}>{sum.text}</span>}
				</h3>
				{!d || d.checks.length === 0 ? (
					<p className="m-0 ds-muted text-[12.5px]">
						{!d ? "Loading checks…" : "No checks reported"}
					</p>
				) : (
					<CheckList checks={d.checks} showTitle />
				)}
			</section>
			{d && d.comments.length > 0 && (
				<section aria-label="Review comments">
					<h3 className="flex items-center gap-2 mb-1.5 text-xs font-semibold text-[var(--ds-text-2)]">
						Review comments{" "}
						<span className="g-sum none">{d.comments.length}</span>
					</h3>
					<ul className="grid gap-1 m-0 p-0 list-none">
						{d.comments.map((c, i) => (
							<li
								key={`${c.author}-${i}`}
								className="g-comment p-2 rounded-lg bg-[var(--ds-surface-2)]"
							>
								<div className="flex flex-wrap items-center gap-1.5 text-xs">
									<MessageSquareIcon
										className="size-[13px] ds-muted"
										aria-hidden="true"
									/>
									<strong>{c.author}</strong>
									{c.path && (
										<span className="font-mono text-[11.5px] ds-muted">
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
									<p className="mt-1 mb-0 whitespace-pre-wrap break-words max-h-[9em] overflow-hidden text-[12.5px] text-[var(--ds-text-2)]">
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
					className="grid gap-2 px-3 py-2.5 border border-[var(--ds-border)] rounded-[10px] bg-[var(--ds-surface-2)] text-[12.5px]"
					role="region"
					aria-label="Merge options"
				>
					<div className="flex items-center justify-between gap-2">
						<label htmlFor={`g-merge-m-${mobile ? "p" : "d"}`}>Method</label>
						<select
							id={`g-merge-m-${mobile ? "p" : "d"}`}
							className={mobile ? "g-input" : "d-input"}
							value={method}
							onChange={(e) =>
								setMethod(e.target.value as "squash" | "merge" | "rebase")
							}
						>
							<option value="squash">Squash &amp; merge</option>
							<option value="merge">Merge commit</option>
							<option value="rebase">Rebase &amp; merge</option>
						</select>
					</div>
					<label className="flex items-center gap-1.5 text-[var(--ds-text-2)]">
						<input
							type="checkbox"
							checked={deleteBranch}
							onChange={(e) => setDeleteBranch(e.target.checked)}
						/>{" "}
						Delete branch after merge
					</label>
					<label className="flex items-center gap-1.5 text-[var(--ds-text-2)]">
						<input
							type="checkbox"
							checked={removeWorktree}
							onChange={(e) => setRemoveWorktree(e.target.checked)}
						/>{" "}
						Remove linked worktree
					</label>
					<div className="g-merge-actions flex items-center justify-end gap-2 flex-wrap">
						<button
							type="button"
							className={mobile ? "m-btn gray" : "d-btn sm"}
							disabled={merging}
							onClick={() => setMergeOpen(false)}
						>
							Cancel
						</button>
						<button
							type="button"
							className={mobile ? "m-btn" : "d-btn sm primary"}
							disabled={merging}
							onClick={() => void runMerge()}
						>
							{merging ? "Merging…" : "Confirm merge"}
						</button>
					</div>
				</div>
			)}
			<div className="g-pr-foot">
				{canMerge && (
					<button
						type="button"
						className={mobile ? "m-btn gray wide" : "d-btn sm"}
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
						className={mobile ? "m-btn gray wide" : "d-btn sm"}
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
						className={mobile ? "m-btn gray wide" : "d-btn sm"}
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
					className={mobile ? "m-btn tinted wide" : "d-btn sm"}
					disabled={!canAsk}
					title={
						canAsk
							? undefined
							: "Nothing to fix: no failing checks or comments."
					}
					onClick={() => onAsk(text)}
				>
					<CircleDotIcon aria-hidden="true" />
					Ask {agent.name} to fix
				</button>
			</div>
		</div>
	);
}

/** Sends the fix request to the agent (the app's normal send path). */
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
				description: "Who gets it changed. Try again.",
			});
			return false;
		}
		void toast(`Asked ${agent.name} to fix`, { tone: "success" });
		return true;
	} catch (e) {
		const { ProveCancelled } = await import("../../api/client.ts");
		if (e instanceof ProveCancelled) return false;
		void toast(`Couldn't send to ${agent.name}`, {
			tone: "error",
			description: (e as Error).message,
		});
		return false;
	}
}

/** The confirm before sending: the text can be read and edited first. */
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
			<p className="m-0 text-[var(--ds-text-2)] text-[12.5px]">
				This sends the PR's failing checks and review comments to {agent.name}.
				Review comments come from GitHub: read them before you send.
			</p>
			<textarea
				className={mobile ? "g-textarea" : "d-input g-textarea"}
				aria-label="Message"
				value={text}
				onChange={(e) => setText(e.target.value)}
				rows={mobile ? 8 : 10}
			/>
			<div
				className={
					mobile
						? "flex gap-2 justify-end flex-wrap [&>*]:flex-auto [&>*]:whitespace-nowrap"
						: "d-pop-foot"
				}
			>
				<button
					type="button"
					className={mobile ? "m-btn gray" : "d-btn"}
					onClick={onDone}
				>
					Cancel
				</button>
				<button
					type="button"
					className={mobile ? "m-btn" : "d-btn primary"}
					disabled={!text.trim() || sending}
					onClick={async () => {
						setSending(true);
						const ok = await sendFix(agent, text.trim());
						setSending(false);
						if (ok) onDone();
					}}
				>
					{sending ? "Sending…" : `Send to ${agent.name}`}
				</button>
			</div>
		</div>
	);
}
