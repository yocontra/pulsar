import {
	ChevronDownIcon,
	GitCommitHorizontalIcon,
	GitPullRequestIcon,
	UploadIcon,
} from "lucide-react";
import { DropdownMenu, Tooltip } from "radix-ui";
import { type ReactNode, useEffect, useState } from "react";
import type { AgentRow } from "../../api/types.ts";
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
import { GitStat } from "./PrCard.tsx";
import { Progress } from "./Progress.tsx";
import { useGitRunner, useGitStatus } from "./run.ts";
import "./git.css";

const ICON: Record<Step, typeof UploadIcon> = {
	commit: GitCommitHorizontalIcon,
	push: UploadIcon,
	pr: GitPullRequestIcon,
};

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

function GitDesktopImpl({ agent }: { agent: AgentRow; mobile: boolean }) {
	const status = useGitStatus(agent.id).data;
	const run = useGitRunner(agent, status);
	const [menuOpen, setMenuOpen] = useState(false);
	const reasons = gitStepReasons(status, agent.machine);
	const openPrUrl = status && prOpen(status) ? httpsOnly(status.pr?.url) : null;
	const menuEnabled = !!openPrUrl || Object.values(reasons).some((why) => !why);
	useEffect(() => {
		if (!menuEnabled) setMenuOpen(false);
	}, [menuEnabled]);
	if (
		!can("git") ||
		!status ||
		(!status.available && status.reason !== "git_failed")
	)
		return null;
	const quick = quickAction(status, agent.machine);
	const busy = run.phase.kind === "running" || run.phase.kind === "paused";
	const QuickIcon = ICON[quick.steps.at(-1) ?? "commit"];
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
									className="ds-btn is-sm g-main"
									href={quick.href}
									target="_blank"
									rel="noopener noreferrer"
									title={status.pr ? "View PR" : quick.label}
								>
									<GitPullRequestIcon aria-hidden="true" />
									<span className="d-btn-label">
										{status.pr ? "View PR" : quick.label}
									</span>
								</a>
							) : (
								<button
									type="button"
									className="ds-btn is-sm g-main"
									aria-disabled={quick.disabled ? true : undefined}
									title={quick.disabled ?? quick.label}
									onClick={() =>
										!quick.disabled && !busy && run.start(quick.steps)
									}
								>
									<QuickIcon aria-hidden="true" />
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
									className="ds-btn is-sm is-icon g-more"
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
									className="d-menu !relative z-[60] min-w-[240px] max-w-[calc(100vw-16px)]"
									align="end"
									sideOffset={6}
									collisionPadding={8}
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
						<p className="max-h-[40dvh] overflow-y-auto whitespace-pre-wrap break-words">
							{run.confirm.body}
						</p>
					</div>
					<div className="d-pop-foot">
						<button
							type="button"
							className="ds-btn"
							onClick={() => run.confirm?.resolve(false)}
						>
							Cancel
						</button>
						<button
							type="button"
							className="ds-btn is-primary"
							onClick={() => run.confirm?.resolve(true)}
						>
							{run.confirm.ok}
						</button>
					</div>
				</Layer>
			)}
		</Tooltip.Provider>
	);
}

export default observer(GitDesktopImpl);
export { GitStat };
