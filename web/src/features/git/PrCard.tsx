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
import { api, ProveCancelled, request } from "../../api/client.ts";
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

const CHECK_ICON: Record<GitCheck["state"], typeof CheckIcon> = {
	pass: CheckIcon,
	fail: XIcon,
	pending: LoaderIcon,
	skipped: CircleIcon,
};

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
			<div className="g-pr-card">
				<p className="g-pr-empty">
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
			const res = await api.acting(
				"git.merge",
				{ agent: agent.id },
				params,
				(assertion) =>
					request<GitMergeResult>(
						`/agents/${encodeURIComponent(agent.id)}/git/merge`,
						{
							method: "POST",
							body: {
								...params,
								...(assertion !== undefined ? { assertion } : {}),
							},
						},
					),
			);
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
		<div className={`g-pr-card${mobile ? " mobile" : ""}`}>
			<div className="g-pr-head">
				<GitPullRequestIcon
					aria-hidden="true"
					className={`g-pr-ico ${pr.state}`}
				/>
				<div className="g-pr-title">
					<ExtLink href={pr.url || null}>
						<span className="g-pr-num">#{pr.number}</span> {pr.title}
						{pr.url && <ExternalLinkIcon aria-hidden="true" />}
					</ExtLink>
					<span className="g-pr-sub">
						<span className={`g-pr-state ${pr.state}`}>
							{PR_STATE[pr.state]}
						</span>
						{pr.head} → {pr.base}
						{d?.review && (
							<span className="g-pr-review"> · {REVIEW[d.review]}</span>
						)}
					</span>
				</div>
			</div>
			<section aria-label="Checks" className="g-pr-sec">
				<h3>
					Checks
					{sum && <span className={`g-sum ${sum.tone}`}>{sum.text}</span>}
				</h3>
				{!d ? (
					<p className="g-pr-empty">Loading checks…</p>
				) : d.checks.length === 0 ? (
					<p className="g-pr-empty">No checks reported</p>
				) : (
					<ul className="g-checks">
						{d.checks.map((c, i) => {
							const Icon = CHECK_ICON[c.state];
							return (
								<li key={`${c.name}-${i}`} className={`g-check ${c.state}`}>
									<Icon aria-label={c.state} />
									<ExtLink href={c.url}>
										<span title={`${c.name}: ${c.state}`}>{c.name}</span>
									</ExtLink>
									{c.workflow && (
										<span className="g-check-wf">{c.workflow}</span>
									)}
								</li>
							);
						})}
					</ul>
				)}
			</section>
			{d && d.comments.length > 0 && (
				<section aria-label="Review comments" className="g-pr-sec">
					<h3>
						Review comments{" "}
						<span className="g-sum none">{d.comments.length}</span>
					</h3>
					<ul className="g-comments">
						{d.comments.map((c, i) => (
							<li key={`${c.author}-${i}`} className="g-comment">
								<div className="g-comment-by">
									<MessageSquareIcon aria-hidden="true" />
									<strong>{c.author}</strong>
									{c.path && (
										<span className="g-comment-at">
											{c.path}
											{c.line ? `:${c.line}` : ""}
										</span>
									)}
									{c.verdict === "changes_requested" && (
										<span className="g-pr-state closed">Changes requested</span>
									)}
								</div>
								{c.body && <p className="g-comment-body">{c.body}</p>}
							</li>
						))}
					</ul>
				</section>
			)}
			{mergeOpen && (
				<div className="g-merge-box" role="region" aria-label="Merge options">
					<div className="g-merge-row">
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
					<label className="g-merge-check">
						<input
							type="checkbox"
							checked={deleteBranch}
							onChange={(e) => setDeleteBranch(e.target.checked)}
						/>{" "}
						Delete branch after merge
					</label>
					<label className="g-merge-check">
						<input
							type="checkbox"
							checked={removeWorktree}
							onChange={(e) => setRemoveWorktree(e.target.checked)}
						/>{" "}
						Remove linked worktree
					</label>
					<div className="g-merge-actions">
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
		<div className={`g-ask${mobile ? " mobile" : ""}`}>
			<p className="g-ask-note">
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
			<div className={mobile ? "g-sheet-foot" : "d-pop-foot"}>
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
