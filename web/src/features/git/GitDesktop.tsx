/**
 * Desktop git actions in the session header: "+N −M", the PR chip (its
 * card in a popover) and a split button: the quick action for this
 * worktree, and a menu with Commit / Push / Create PR. A disabled control
 * says why on hover. While an action runs, its progress replaces the
 * button (spinner, step, timer).
 */
import {
	ChevronDownIcon,
	GitCommitHorizontalIcon,
	GitPullRequestIcon,
	UploadIcon,
} from "lucide-react";
import { DropdownMenu, Popover, Tooltip } from "radix-ui";
import { type ReactNode, useEffect, useState } from "react";
import type { AgentRow, GitStatus } from "../../api/types.ts";
import { canShowChanges, useChangesPeek } from "../../changes/data.ts";
import { toggleChanges } from "../../changes/panel-state.ts";
import { Layer } from "../../components/desktop/Layer.tsx";
import { observer } from "../../lib/signals.ts";
import { can } from "../../lib/store.ts";
import { CommitForm } from "./CommitForm.tsx";
import {
	gitStepReasons,
	httpsOnly,
	prOpen,
	quickAction,
	type Step,
} from "./model.ts";
import { AskFixForm, PR_STATE, PrCard } from "./PrCard.tsx";
import { Progress } from "./Progress.tsx";
import { useGitRunner, useGitStatus } from "./run.ts";
import "./git.css";

function Tip({ text, children }: { text: string | null; children: ReactNode }) {
	if (!text) return <>{children}</>;
	return (
		<Tooltip.Root delayDuration={150}>
			<Tooltip.Trigger asChild>{children}</Tooltip.Trigger>
			<Tooltip.Portal>
				<Tooltip.Content className="g-tip" side="bottom" sideOffset={6}>
					{text}
				</Tooltip.Content>
			</Tooltip.Portal>
		</Tooltip.Root>
	);
}

/** "+N −M" with a per-file breakdown on hover. */
function ChangesStat({ agentId }: { agentId: string }) {
	const peek = useChangesPeek(agentId).data;
	if (!peek || !canShowChanges(peek) || peek.total === 0) return null;
	const top = peek.files.slice(0, 12);
	return (
		<Tooltip.Root delayDuration={200}>
			<Tooltip.Trigger asChild>
				<button
					type="button"
					className="g-head-stat inline-flex items-center h-7 px-1.5 border-0 rounded-md bg-transparent cursor-pointer hover:bg-[var(--ds-surface-hover)] ds-focus-ring g-stat"
					aria-label={`${peek.total} changed files, ${peek.added} lines added, ${peek.removed} removed`}
					onClick={toggleChanges}
				>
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
						<div key={f.path} className="flex gap-2 font-mono text-[11.5px]">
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
					className={`d-btn sm g-pr-chip ${pr.state}`}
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

const ICON: Record<Step, typeof UploadIcon> = {
	commit: GitCommitHorizontalIcon,
	push: UploadIcon,
	pr: GitPullRequestIcon,
};

function GitDesktopImpl({ agent }: { agent: AgentRow; mobile: boolean }) {
	const q = useGitStatus(agent.id);
	const status = q.data;
	const run = useGitRunner(agent, status);
	const [ask, setAsk] = useState<string | null>(null);
	const [menuOpen, setMenuOpen] = useState(false);
	const reasons = gitStepReasons(status, agent.machine);
	const openPrUrl = status && prOpen(status) ? httpsOnly(status.pr?.url) : null;
	const menuEnabled = !!openPrUrl || Object.values(reasons).some((why) => !why);
	useEffect(() => {
		if (!menuEnabled) setMenuOpen(false);
	}, [menuEnabled]);
	if (!can("git")) return null;
	// Nothing to show for a folder that isn't a repo (or no folder).
	if (!status || (!status.available && status.reason !== "git_failed"))
		return null;
	const quick = quickAction(status, agent.machine);
	const busy = run.phase.kind === "running" || run.phase.kind === "paused";
	const items: { step: Step; label: string }[] = [
		{ step: "commit", label: "Commit…" },
		{
			step: "push",
			label: status.pushTo ? `Push to ${status.pushTo}` : "Push",
		},
		{ step: "pr", label: "Create PR" },
	];
	return (
		<Tooltip.Provider>
			<div className="inline-flex items-center gap-1.5">
				<ChangesStat agentId={agent.id} />
				{status.pr && <PrChip agent={agent} status={status} onAsk={setAsk} />}
				{run.phase.kind !== "idle" ? (
					<Progress phase={run.phase} run={run} mobile={false} />
				) : (
					<div
						className="g-split inline-flex"
						role="group"
						aria-label="Git actions"
					>
						<Tip text={quick.disabled ?? null}>
							{quick.href ? (
								<a
									className="d-btn sm g-main"
									href={quick.href}
									target="_blank"
									rel="noopener noreferrer"
									title={status.pr ? "View PR" : quick.label}
								>
									<GitPullRequestIcon aria-hidden="true" />
									{/* The PR chip beside it shows the number and state. */}
									<span className="d-btn-label">
										{status.pr ? "View PR" : quick.label}
									</span>
								</a>
							) : (
								<button
									type="button"
									className="d-btn sm g-main"
									aria-disabled={quick.disabled ? true : undefined}
									title={quick.disabled ?? quick.label}
									onClick={() => {
										if (!quick.disabled && !busy) run.start(quick.steps);
									}}
								>
									{(() => {
										const Icon = ICON[quick.steps.at(-1) ?? "commit"];
										return <Icon aria-hidden="true" />;
									})()}
									<span className="d-btn-label">{quick.label}</span>
								</button>
							)}
						</Tip>
						<DropdownMenu.Root
							open={menuEnabled && menuOpen}
							onOpenChange={setMenuOpen}
						>
							<DropdownMenu.Trigger asChild>
								<button
									type="button"
									className="d-btn sm icon g-more"
									aria-label="More git actions"
									disabled={!menuEnabled}
									title={
										menuEnabled
											? "More git actions"
											: "No Git actions available"
									}
								>
									<ChevronDownIcon aria-hidden="true" />
								</button>
							</DropdownMenu.Trigger>
							<DropdownMenu.Portal>
								<DropdownMenu.Content
									className="d-menu z-[60] min-w-[240px]"
									align="end"
									sideOffset={6}
								>
									{items.map(({ step, label }) => {
										const Icon = ICON[step];
										const why = reasons[step];
										if (step === "pr" && status.pr && openPrUrl)
											return (
												<DropdownMenu.Item key={step} asChild>
													<a
														href={openPrUrl}
														target="_blank"
														rel="noopener noreferrer"
														className="g-menu-item"
													>
														<Icon aria-hidden="true" />
														<span className="ds-stack gap-0.5">
															View PR #{status.pr.number}
														</span>
													</a>
												</DropdownMenu.Item>
											);
										return (
											<DropdownMenu.Item
												key={step}
												className="g-menu-item"
												disabled={!!why}
												onSelect={() => run.start([step])}
											>
												<Icon aria-hidden="true" />
												<span className="ds-stack gap-0.5">
													{label}
													{why && <small>{why}</small>}
												</span>
											</DropdownMenu.Item>
										);
									})}
								</DropdownMenu.Content>
							</DropdownMenu.Portal>
						</DropdownMenu.Root>
					</div>
				)}
			</div>
			{run.commitThen && (
				<Layer
					title="Commit changes"
					onClose={run.closeCommit}
					className="g-commit-layer w-[min(560px,calc(100vw-32px))]"
					initialFocus={() => {}}
				>
					<CommitForm
						agent={agent}
						status={status}
						mobile={false}
						onCommit={run.commit}
						onCancel={run.closeCommit}
					/>
				</Layer>
			)}
			{run.confirm && (
				<Layer
					title={run.confirm.title}
					hideTitle
					role="alertdialog"
					onClose={() => run.confirm?.resolve(false)}
					className="d-confirm"
					initialFocus={() => {}}
				>
					<div className="d-confirm-body">
						<h2>{run.confirm.title}</h2>
						<p>{run.confirm.body}</p>
					</div>
					<div className="d-pop-foot">
						<button
							type="button"
							className="d-btn"
							onClick={() => run.confirm?.resolve(false)}
						>
							Cancel
						</button>
						<button
							type="button"
							className="d-btn primary"
							onClick={() => run.confirm?.resolve(true)}
						>
							{run.confirm.ok}
						</button>
					</div>
				</Layer>
			)}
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

export default observer(GitDesktopImpl);
