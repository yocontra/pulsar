import { GitPullRequestIcon } from "lucide-react";
import { Popover, Tooltip } from "radix-ui";
import { useState } from "react";
import type { AgentRow, GitStatus } from "../../api/types.ts";
import { canShowChanges, useChangesPeek } from "../../changes/data.ts";
import { toggleChanges } from "../../changes/panel-state.ts";
import { Layer } from "../../components/desktop/Layer.tsx";
import { observer } from "../../lib/signals.ts";
import { can } from "../../lib/store.ts";
import { AskFixForm, PR_STATE, PrCard } from "./PrCard.tsx";
import { useGitStatus } from "./run.ts";
import "./git.css";

function ChangesStat({ agentId }: { agentId: string }) {
	const peek = useChangesPeek(agentId).data;
	if (!peek || !canShowChanges(peek) || peek.total === 0) return null;
	const top = peek.files.slice(0, 12);
	return (
		<Tooltip.Root delayDuration={200}>
			<Tooltip.Trigger asChild>
				<button
					type="button"
					className="inline-flex items-center h-7 px-1.5 border-0 rounded-md bg-transparent cursor-pointer hover:bg-[var(--ds-surface-hover)] ds-focus-ring g-stat"
					aria-label={`${peek.total} changed files, ${peek.added} lines added, ${peek.removed} removed`}
					onClick={toggleChanges}
				>
					<span className="font-sans text-[var(--ds-text-2)]">Changes</span>
					<span className="g-add">+{peek.added}</span>
					<span className="g-del">−{peek.removed}</span>
				</button>
			</Tooltip.Trigger>
			<Tooltip.Portal>
				<Tooltip.Content
					className="g-tip grid gap-0.5 max-w-[420px]"
					side="bottom"
					sideOffset={6}
				>
					{top.map((f) => (
						<div
							key={f.path}
							className="flex gap-2 font-mono text-[length:var(--ds-text-caption)]"
						>
							<span className="flex-1 ds-ellipsis">{f.path}</span>
							<span className="g-add">+{f.added ?? 0}</span>
							<span className="g-del">−{f.removed ?? 0}</span>
						</div>
					))}
					{peek.total > top.length && (
						<div className="opacity-75">and {peek.total - top.length} more</div>
					)}
				</Tooltip.Content>
			</Tooltip.Portal>
		</Tooltip.Root>
	);
}

function PrChip({
	agent,
	status,
	onAsk,
}: {
	agent: AgentRow;
	status: GitStatus;
	onAsk: (text: string) => void;
}) {
	const [open, setOpen] = useState(false);
	const pr = status.pr!;
	return (
		<Popover.Root open={open} onOpenChange={setOpen}>
			<Popover.Trigger asChild>
				<button
					type="button"
					className={`ds-btn is-sm g-pr-chip ${pr.state}`}
					aria-label={`PR #${pr.number}, ${PR_STATE[pr.state]}`}
					title={`PR #${pr.number} (${PR_STATE[pr.state]}): ${pr.title}`}
				>
					<GitPullRequestIcon aria-hidden="true" />#{pr.number}
				</button>
			</Popover.Trigger>
			<Popover.Portal>
				<Popover.Content
					className="g-pop"
					align="end"
					sideOffset={6}
					aria-label="Pull request"
				>
					{open && (
						<PrCard
							agent={agent}
							fallback={pr}
							mobile={false}
							onAsk={(t) => {
								setOpen(false);
								onAsk(t);
							}}
							onReview={() => setOpen(false)}
						/>
					)}
				</Popover.Content>
			</Popover.Portal>
		</Popover.Root>
	);
}

// The counters of the session header: diff totals and the pull request. The
// header puts this entry in its Details panel, so it must render nothing when
// there is nothing to show (an empty panel hides the Details button).
function GitStatsImpl({ agent }: { agent: AgentRow; mobile: boolean }) {
	const status = useGitStatus(agent.id).data;
	const [ask, setAsk] = useState<string | null>(null);
	if (
		!can("git") ||
		!status ||
		(!status.available && status.reason !== "git_failed")
	)
		return null;
	return (
		<Tooltip.Provider>
			<ChangesStat agentId={agent.id} />
			{status.pr && <PrChip agent={agent} status={status} onAsk={setAsk} />}
			{ask !== null && (
				<Layer
					title={`Ask ${agent.name} to fix`}
					onClose={() => setAsk(null)}
					className="g-ask-layer w-[min(600px,calc(100vw-32px))]"
				>
					<AskFixForm
						agent={agent}
						initial={ask}
						mobile={false}
						onDone={() => setAsk(null)}
					/>
				</Layer>
			)}
		</Tooltip.Provider>
	);
}

export default observer(GitStatsImpl);
