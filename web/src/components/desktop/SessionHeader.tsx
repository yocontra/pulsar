import {
	ArrowUpRightIcon,
	BookmarkIcon,
	Columns2Icon,
	FolderIcon,
	GitBranchIcon,
	GitForkIcon,
	GitPullRequestIcon,
	LaptopIcon,
	SquareIcon,
	SquareTerminalIcon,
	TerminalIcon,
} from "lucide-react";
import { lazy, Suspense, useEffect, useState } from "react";
import type { AgentRow } from "../../api/types.ts";
import { useChangesPeek } from "../../changes/data.ts";
import { takeStopAsk, useStopping } from "../../data/index.ts";
import {
	AgentAvatar,
	harnessName,
	STATUS_LABEL,
	StatusBadge,
} from "../../ds/index.ts";
import {
	fullDate,
	shortModel,
	stateLabel,
	tagValue,
	timer,
} from "../../lib/format.ts";
import { branchLink, prLink, repoLink } from "../../lib/links.ts";
import { Slot } from "../../lib/registry.tsx";
import { navigate } from "../../lib/router.ts";
import { observer } from "../../lib/signals.ts";
import {
	openInSplit,
	terminalDrawer,
	toggleTerminalDrawer,
} from "../../lib/splits.ts";
import { can } from "../../lib/store.ts";

import { ExtLink } from "../ExtLink.tsx";
import { withKeys } from "../ui/kbd.tsx";
import { StopConfirm } from "./StopConfirm.tsx";
import { SessionHeaderSkeleton } from "./skeletons.tsx";

/** Live status with its timer: "Working 04:12", "Idle 40m", "Approval 01:03". */
function LiveStatusImpl({ agent }: { agent: AgentRow }) {
	const [, tick] = useState(0);
	useEffect(() => {
		const t = setInterval(() => tick((n) => n + 1), 1000);
		return () => clearInterval(t);
	}, []);
	const s = agent.state;
	const stopping = useStopping(agent.id);
	const word = stopping
		? "Stopping…"
		: s === "needs-you"
			? agent.needsYou?.reason === "approval"
				? // A question or plan (needs-you "Answer: …", "Review plan").
					/^Approve /.test(agent.needsYou.detail ?? "Approve ")
					? "Waiting for approval"
					: "Waiting for your answer"
				: agent.needsYou?.reason === "terminal"
					? "Waiting in the terminal"
					: "Asked you"
			: s === "idle"
				? agent.sessionFrom === "folder"
					? `${STATUS_LABEL.idle} · last session`
					: stateLabel(STATUS_LABEL.idle, agent.stateSince)
				: STATUS_LABEL[s];
	return (
		<StatusBadge
			state={s}
			live={s === "busy"}
			variant="soft"
			title={
				agent.stateSince
					? `${STATUS_LABEL[s]} since ${fullDate(agent.stateSince)}`
					: undefined
			}
		>
			<span aria-live="polite">{word}</span>
			{(s === "busy" || s === "needs-you") && (
				<span className="ds-status-timer">{timer(agent.stateSince)}</span>
			)}
		</StatusBadge>
	);
}
const LiveStatus = observer(LiveStatusImpl);

const AgentControlPanels = lazy(
	() => import("../../features/control/AgentControlPanels.tsx"),
);

function lineageText(lineage: NonNullable<AgentRow["lineage"]>): string {
	const parent = lineage.parentName ?? lineage.parentId;
	switch (lineage.kind) {
		case "fork":
			return `Forked from ${parent}`;
		case "spawn":
			return `Spawned by ${parent}`;
		case "handoff":
			return `Handed off from ${parent}`;
	}
}

/**
 * Desktop session header: who (avatar, name, live status), where (machine,
 * project, branch, PR) and Stop, which always confirms.
 */
function DesktopSessionHeaderImpl({
	agent,
	extra,
}: {
	agent: AgentRow | null;
	/** More actions before Stop (the changes toggle). */
	extra?: React.ReactNode;
}) {
	const inRepo = useChangesPeek(agent?.id ?? "").data?.available;
	const [confirmId, setConfirmId] = useState<string | null>(null);
	const [controlMode, setControlMode] = useState<
		"scripts" | "fork" | "checkpoints" | null
	>(null);
	const [archiving, setArchiving] = useState(false);
	const agentId = agent?.id;
	const canStop = !!agent?.canStop && can("stop");
	useEffect(() => {
		setConfirmId(agentId && takeStopAsk(agentId) && canStop ? agentId : null);
		if (!canStop || !agentId) return;
		const ask = (event: Event) => {
			if (
				event instanceof CustomEvent &&
				(event.detail !== agentId || !takeStopAsk(agentId))
			)
				return;
			setConfirmId(agentId);
		};
		addEventListener("pulsar:stop", ask);
		return () => removeEventListener("pulsar:stop", ask);
	}, [agentId, canStop]);
	if (!agent) return <SessionHeaderSkeleton />;
	const pr = tagValue(agent.tags, "pr");
	const worktree = tagValue(agent.tags, "worktree");
	const model = shortModel(agent.model);
	const isSub = agent.id.includes("/sub:");
	const termOpen = terminalDrawer.value?.agentId === agent.id;
	const toggleArchive = async () => {
		if (archiving) return;
		setArchiving(true);
		try {
			const { toggleAgentArchive } = await import(
				"../../features/control/AgentControlPanels.tsx"
			);
			await toggleAgentArchive(agent);
		} finally {
			setArchiving(false);
		}
	};
	return (
		<header className="d-session-head session-header">
			<div className="d-sh-top">
				<AgentAvatar harness={agent.harness} size="md" />
				<div className="d-sh-id">
					<div className="d-sh-line1">
						<h1 title={`${agent.name} on ${agent.machine}`}>{agent.name}</h1>
						<LiveStatus agent={agent} />
						{agent.lineage && (
							<button
								type="button"
								className="inline-flex max-w-[220px] min-w-0 shrink items-center gap-1 rounded-full border border-[var(--ds-control-border)] bg-[var(--ds-control)] px-2 py-0.5 text-xs font-medium text-[var(--ds-text-2)] hover:bg-[var(--ds-control-hover)] hover:text-[var(--ds-text)]"
								title={lineageText(agent.lineage)}
								onClick={() =>
									navigate({ view: "agent", id: agent.lineage!.parentId })
								}
							>
								<GitForkIcon className="size-3 shrink-0" aria-hidden="true" />
								<span className="truncate">{lineageText(agent.lineage)}</span>
							</button>
						)}
					</div>
				</div>
				<div className="d-sh-actions">
					{extra}
					<Slot
						name={agent.archived ? "archive.header" : "session.header"}
						agent={agent}
						mobile={false}
					/>
					{!agent.archived && !isSub && (
						<button
							type="button"
							className="d-btn sm"
							title="Open in split pane"
							onClick={() =>
								openInSplit({ view: "agent", id: agent.id }, agent.name)
							}
						>
							<Columns2Icon aria-hidden="true" />
							<span className="d-btn-label">Split</span>
						</button>
					)}
					{!agent.archived && !isSub && (
						<button
							type="button"
							className={`d-btn sm${termOpen ? " is-active" : ""}`}
							aria-pressed={termOpen}
							title="Open integrated terminal (Ctrl+`)"
							onClick={(e) => {
								const paneId =
									e.currentTarget
										.closest("[data-pane-id]")
										?.getAttribute("data-pane-id") ?? null;
								toggleTerminalDrawer(agent.id, undefined, paneId);
							}}
						>
							<SquareTerminalIcon aria-hidden="true" />
							<span className="d-btn-label">Terminal</span>
						</button>
					)}
					{!agent.archived && !isSub && agent.cwd && (
						<button
							type="button"
							className="d-btn sm"
							title="Run repository scripts"
							onClick={() => setControlMode("scripts")}
						>
							<TerminalIcon aria-hidden="true" />
							<span className="d-btn-label">Scripts</span>
						</button>
					)}
					{!agent.archived && !isSub && agent.cwd && (
						<button
							type="button"
							className="d-btn sm"
							title="Checkpoints & rewind"
							onClick={() => setControlMode("checkpoints")}
						>
							<BookmarkIcon aria-hidden="true" />
							<span className="d-btn-label">Checkpoints</span>
						</button>
					)}
					{!agent.archived && !isSub && (
						<button
							type="button"
							className="d-btn sm"
							title="Fork agent"
							onClick={() => setControlMode("fork")}
						>
							<GitForkIcon aria-hidden="true" />
							<span className="d-btn-label">Fork</span>
						</button>
					)}
					{(!agent.archived || agent.softArchived) && !isSub && (
						<button
							type="button"
							className="d-btn sm"
							disabled={archiving}
							title={agent.softArchived ? "Unarchive agent" : "Archive agent"}
							onClick={() => void toggleArchive()}
						>
							{agent.softArchived ? (
								<ArrowUpRightIcon aria-hidden="true" />
							) : (
								<FolderIcon aria-hidden="true" />
							)}
							<span className="d-btn-label">
								{agent.softArchived ? "Unarchive" : "Archive"}
							</span>
						</button>
					)}
					{canStop && (
						<button
							type="button"
							className="d-btn sm d-stop"
							onClick={() => setConfirmId(agent.id)}
							title={withKeys("Stop the current turn", ["mod", "."])}
						>
							<SquareIcon aria-hidden="true" />
							<span className="d-btn-label">Stop</span>
						</button>
					)}
				</div>
			</div>
			<div className="d-sh-bar">
				<p className="d-sh-meta">
					<span title={`Machine: ${agent.machine}`}>
						<LaptopIcon aria-hidden="true" />
						{agent.machine}
					</span>
					{agent.project && (
						<span title={`Project: ${agent.project}`} className="d-sh-shrink">
							<ExtLink
								href={inRepo ? repoLink(agent.repoUrl) : null}
								className="d-sh-repo"
							>
								<FolderIcon aria-hidden="true" />
								<span className="d-sh-project">{agent.project}</span>
							</ExtLink>
						</span>
					)}
					{inRepo && agent.branch && (
						<span
							title={`Branch: ${agent.branch}${worktree ? `, worktree ${worktree}` : ""}`}
							className="d-sh-shrink is-branch"
						>
							<ExtLink
								href={branchLink(agent.repoUrl, agent.branch)}
								className="d-sh-branch-link"
							>
								<GitBranchIcon aria-hidden="true" />
								<span className="d-sh-branch">{agent.branch}</span>
							</ExtLink>
						</span>
					)}
					{inRepo && pr && (
						<span title={`Pull request #${pr}`}>
							<ExtLink href={prLink(agent.repoUrl, pr)} className="d-sh-pr">
								<GitPullRequestIcon aria-hidden="true" />
								PR #{pr}
							</ExtLink>
						</span>
					)}
				</p>
				<span
					className="d-sh-model"
					title={`${harnessName(agent.harness)}${agent.model ? ` · ${agent.model}` : ""}`}
				>
					{harnessName(agent.harness)}
					{agent.capabilities?.surface === "managed-acp" && " · ACP"}
					{agent.capabilities?.host &&
						` · ${harnessName(agent.capabilities.host)}`}
					{model && (
						<>
							<span className="d-dot-sep" aria-hidden="true" />
							{model}
						</>
					)}
				</span>
			</div>
			{confirmId === agent.id && canStop && (
				<StopConfirm agent={agent} onClose={() => setConfirmId(null)} />
			)}
			{controlMode && (
				<Suspense fallback={null}>
					<AgentControlPanels
						agent={agent}
						mode={controlMode}
						onClose={() => setControlMode(null)}
					/>
				</Suspense>
			)}
		</header>
	);
}

export const DesktopSessionHeader = observer(DesktopSessionHeaderImpl);
