import {
	ArrowUpRightIcon,
	BookmarkIcon,
	Columns2Icon,
	EllipsisIcon,
	EyeIcon,
	FolderIcon,
	FolderTreeIcon,
	GitBranchIcon,
	GitForkIcon,
	GitPullRequestIcon,
	InfoIcon,
	LaptopIcon,
	SquareIcon,
	SquareTerminalIcon,
	TerminalIcon,
} from "lucide-react";
import { DropdownMenu } from "radix-ui";
import { lazy, Suspense, useEffect, useId, useRef, useState } from "react";
import type { AgentRow } from "../api/types.ts";
import { observer } from "../base/signals.ts";
import { useChangesPeek } from "../changes/data.ts";
import { ExtLink } from "../components/ExtLink.tsx";
import { StopConfirm } from "../components/StopConfirm.tsx";
import { useNow } from "../data/clock.ts";
import { takeStopAsk, useStopping } from "../data/index.ts";
import { harnessName, STATUS_LABEL, StatusBadge } from "../ds/index.ts";
import { withKeys } from "../ds/ui/kbd.tsx";
import { Btn } from "../ds/ui/kit.tsx";
import { fileRoute } from "../lib/file-links.ts";
import {
	age,
	fullDate,
	shortModel,
	stateLabel,
	tagValue,
} from "../lib/format.ts";
import { bindingFor } from "../lib/keybindings.ts";
import { branchLink, prLink, repoLink } from "../lib/links.ts";
import { slotEntries } from "../lib/registry.tsx";
import { navigate } from "../lib/router.ts";
import {
	activePaneId,
	openInSplit,
	terminalDrawer,
	toggleTerminalDrawer,
} from "../lib/splits.ts";
import { can, offlineView } from "../lib/store.ts";
import { AgentEmblem } from "../mobile/AgentEmblem.tsx";
import { moodOf } from "../mobile/emblem.ts";
import { openHandoff } from "../session/handoff.ts";
import { SessionHeaderSkeleton } from "./skeletons.tsx";

function LiveStatusImpl({ agent }: { agent: AgentRow }) {
	useNow();
	const s = agent.state;
	const stopping = useStopping(agent.id);
	if (offlineView())
		return (
			<StatusBadge state="offline" variant="soft">
				Saved copy
			</StatusBadge>
		);
	const word = stopping
		? "Stopping…"
		: s === "needs-you"
			? agent.needsYou?.reason === "approval"
				? /^Approve /.test(agent.needsYou.detail ?? "Approve ")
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
				<span className="ds-status-timer">{age(agent.stateSince)}</span>
			)}
		</StatusBadge>
	);
}
const LiveStatus = observer(LiveStatusImpl);

const AgentControlPanels = lazy(
	() => import("../features/control/AgentControlPanels.tsx"),
);

// Counters and cost go in the Details panel. Actions and warnings stay in the
// row. In a narrow pane every entry but a warning goes in the panel.
const DETAIL_IDS = new Set(["issue", "usage", "git.stats"]);
const WARNING_IDS = new Set(["limits"]);
const NARROW_PX = 760;

const HeaderSlot = observer(function HeaderSlot({
	agent,
	part,
	narrow,
}: {
	agent: AgentRow;
	part: "row" | "details";
	narrow: boolean;
}) {
	const list = slotEntries(
		agent.archived ? "archive.header" : "session.header",
	).filter((e) => {
		if (e.only === "phone") return false;
		const details = WARNING_IDS.has(e.id)
			? false
			: narrow || DETAIL_IDS.has(e.id);
		return details === (part === "details");
	});
	return (
		<>
			{list.map((e) => (
				<e.component key={e.id} agent={agent} mobile={false} />
			))}
		</>
	);
});

function useNarrow(el: HTMLElement | null) {
	const [narrow, setNarrow] = useState(false);
	useEffect(() => {
		if (!el || typeof ResizeObserver === "undefined") return;
		const ro = new ResizeObserver(([entry]) => {
			if (entry) setNarrow(entry.contentRect.width < NARROW_PX);
		});
		ro.observe(el);
		return () => ro.disconnect();
	}, [el]);
	return narrow;
}

// Clicks in a popover, dialog or menu that a panel item opened are not
// "outside": those layers render in a portal.
const PANEL_CHILD_LAYERS =
	'[data-radix-popper-content-wrapper], [role="dialog"], [role="menu"]';

function useDetailsPanel(agentId: string | undefined) {
	const [open, setOpen] = useState(false);
	const button = useRef<HTMLButtonElement>(null);
	const panel = useRef<HTMLDivElement>(null);
	useEffect(() => setOpen(false), [agentId]);
	useEffect(() => {
		if (!open) return;
		const down = (e: PointerEvent) => {
			const t = e.target instanceof Element ? e.target : null;
			if (
				!t ||
				button.current?.contains(t) ||
				panel.current?.contains(t) ||
				t.closest(PANEL_CHILD_LAYERS)
			)
				return;
			setOpen(false);
		};
		const key = (e: KeyboardEvent) => {
			if (e.key !== "Escape") return;
			e.preventDefault();
			setOpen(false);
			if (panel.current?.contains(document.activeElement))
				button.current?.focus();
		};
		addEventListener("pointerdown", down, true);
		addEventListener("keydown", key);
		return () => {
			removeEventListener("pointerdown", down, true);
			removeEventListener("keydown", key);
		};
	}, [open]);
	return { open, setOpen, button, panel };
}

const menuItem =
	"flex items-center gap-2.5 cursor-pointer rounded-lg px-3 py-2 text-sm outline-none data-[highlighted]:bg-[var(--d-active)] [&>svg]:size-4";
const LINEAGE_VERB = {
	fork: "Forked from",
	spawn: "Spawned by",
	handoff: "Handed off from",
} as const;

function DesktopSessionHeaderImpl({
	agent,
	extra,
}: {
	agent: AgentRow | null;
	extra?: React.ReactNode;
}) {
	const inRepo = useChangesPeek(agent?.id ?? "").data?.available;
	const [confirmId, setConfirmId] = useState<string | null>(null);
	const [controlMode, setControlMode] = useState<
		"scripts" | "fork" | "checkpoints" | null
	>(null);
	const [archiving, setArchiving] = useState(false);
	const agentId = agent?.id;
	const [head, setHead] = useState<HTMLElement | null>(null);
	const narrow = useNarrow(head);
	const details = useDetailsPanel(agentId);
	const { panel } = details;
	const detailsId = useId();
	const canStop = !!agent?.canStop && can("stop");
	useEffect(() => {
		setConfirmId(agentId && takeStopAsk(agentId) && canStop ? agentId : null);
		if (!canStop || !agentId) return;
		const ask = (event: Event) => {
			// The shortcut has no agent: it is for the active pane.
			const pane =
				panel.current?.closest<HTMLElement>("[data-pane-id]")?.dataset.paneId;
			if (
				event instanceof CustomEvent
					? event.detail !== agentId || !takeStopAsk(agentId)
					: pane && pane !== activePaneId.peek()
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
				"../features/control/AgentControlPanels.tsx"
			);
			await toggleAgentArchive(agent);
		} finally {
			setArchiving(false);
		}
	};
	const showPaneTools = !agent.archived && !isSub;
	const split = () => openInSplit({ view: "agent", id: agent.id }, agent.name);
	const toggleTerminal = (from: Element | null) =>
		toggleTerminalDrawer(
			agent.id,
			"attach",
			from?.closest("[data-pane-id]")?.getAttribute("data-pane-id") ?? null,
		);
	const terminalTitle = withKeys(
		termOpen ? "Hide terminal" : "Show terminal",
		bindingFor("toggleTerminal"),
	);
	return (
		<header className="d-session-head session-header" ref={setHead}>
			<div className="d-sh-top">
				<AgentEmblem id={agent.id} mood={moodOf(agent)} size="sm" />
				<div className="d-sh-id">
					<div className="d-sh-line1">
						<h1 title={`${agent.name} on ${agent.machine}`}>{agent.name}</h1>
						<LiveStatus agent={agent} />
						{agent.lineage && (
							<button
								type="button"
								className="d-sh-lineage inline-flex max-w-[220px] min-w-0 shrink items-center gap-1 rounded-full border border-[var(--ds-control-border)] bg-[var(--ds-control)] px-2 py-0.5 text-xs font-medium text-[var(--ds-text-2)] hover:bg-[var(--ds-control-hover)] hover:text-[var(--ds-text)]"
								title={`${LINEAGE_VERB[agent.lineage.kind]} ${agent.lineage.parentName ?? agent.lineage.parentId}`}
								onClick={() =>
									navigate({ view: "agent", id: agent.lineage!.parentId })
								}
							>
								<GitForkIcon className="size-3 shrink-0" aria-hidden="true" />
								<span className="truncate">
									{`${LINEAGE_VERB[agent.lineage.kind]} ${agent.lineage.parentName ?? agent.lineage.parentId}`}
								</span>
							</button>
						)}
					</div>
				</div>
				<div className="d-sh-actions">
					<div className="d-sh-extra">
						{extra}
						<HeaderSlot agent={agent} part="row" narrow={narrow} />
						<Btn
							ref={details.button}
							cls={`ds-btn is-sm d-sh-details-btn${details.open ? " is-active" : ""}`}
							aria-expanded={details.open}
							aria-controls={detailsId}
							title="Details: issue, changes, context and cost"
							onClick={() => details.setOpen((v) => !v)}
						>
							<InfoIcon aria-hidden="true" />
							<span className="d-btn-label">Details</span>
						</Btn>
						{showPaneTools && !narrow && (
							<>
								<Btn
									cls="ds-btn is-sm"
									title="Open in split pane"
									onClick={split}
								>
									<Columns2Icon aria-hidden="true" />
									<span className="d-btn-label">Split</span>
								</Btn>
								<Btn
									cls={`ds-btn is-sm${termOpen ? " is-active" : ""}`}
									aria-pressed={termOpen}
									title={terminalTitle}
									onClick={(e) => toggleTerminal(e.currentTarget)}
								>
									<SquareTerminalIcon aria-hidden="true" />
									<span className="d-btn-label">Terminal</span>
								</Btn>
							</>
						)}
					</div>
					{(!agent.archived || agent.softArchived) && !isSub && (
						<DropdownMenu.Root modal={false}>
							<DropdownMenu.Trigger
								className="ds-btn is-sm"
								aria-label="More actions"
								title="More actions"
							>
								<EllipsisIcon aria-hidden="true" />
							</DropdownMenu.Trigger>
							<DropdownMenu.Portal>
								<DropdownMenu.Content
									align="end"
									sideOffset={6}
									className="d-menu !relative z-[100] min-w-48 p-1 rounded-xl shadow-lg bg-[var(--d-raised)] border border-[var(--d-line)] max-h-[var(--radix-dropdown-menu-content-available-height)] overflow-auto"
								>
									{!agent.archived && (
										<>
											{narrow && (
												<>
													<DropdownMenu.Item
														className={menuItem}
														onSelect={split}
													>
														<Columns2Icon />
														Open in split pane
													</DropdownMenu.Item>
													<DropdownMenu.Item
														className={menuItem}
														onSelect={() => toggleTerminal(head)}
													>
														<SquareTerminalIcon />
														{termOpen ? "Hide terminal" : "Show terminal"}
													</DropdownMenu.Item>
												</>
											)}
											{agent.cwd && (
												<>
													<DropdownMenu.Label className="d-kicker px-3 py-2">
														Workspace
													</DropdownMenu.Label>
													<DropdownMenu.Item
														className={menuItem}
														onSelect={() => navigate(fileRoute(agent.id, ""))}
													>
														<FolderTreeIcon />
														Files
													</DropdownMenu.Item>
													<DropdownMenu.Item
														className={menuItem}
														onSelect={() => setControlMode("scripts")}
													>
														<TerminalIcon />
														Scripts
													</DropdownMenu.Item>
													<DropdownMenu.Item
														className={menuItem}
														onSelect={() => setControlMode("checkpoints")}
													>
														<BookmarkIcon />
														Checkpoints
													</DropdownMenu.Item>
												</>
											)}
											<DropdownMenu.Label className="d-kicker px-3 py-2">
												Session
											</DropdownMenu.Label>
											{can("rooms") && (
												<DropdownMenu.Item
													className={menuItem}
													onSelect={() =>
														navigate({
															view: "page",
															name: "rooms",
															params: { action: "advisor", subject: agent.id },
														})
													}
												>
													<EyeIcon />
													Request review
												</DropdownMenu.Item>
											)}
											<DropdownMenu.Item
												className={menuItem}
												onSelect={() => setControlMode("fork")}
											>
												<GitForkIcon />
												Fork
											</DropdownMenu.Item>
											{can("send") &&
												agent.hasTranscript &&
												agent.sessionFrom !== "folder" && (
													<DropdownMenu.Item
														className={menuItem}
														onSelect={() => openHandoff(agent.id)}
													>
														<ArrowUpRightIcon />
														Hand off
													</DropdownMenu.Item>
												)}
										</>
									)}
									<DropdownMenu.Item
										className={menuItem}
										disabled={archiving}
										onSelect={() => void toggleArchive()}
									>
										<FolderIcon />
										{agent.softArchived ? "Unarchive" : "Archive"}
									</DropdownMenu.Item>
								</DropdownMenu.Content>
							</DropdownMenu.Portal>
						</DropdownMenu.Root>
					)}
					{canStop && (
						<Btn
							cls="ds-btn is-sm d-stop"
							onClick={() => setConfirmId(agent.id)}
							title={withKeys("Stop the current turn", bindingFor("stopTurn"))}
						>
							<SquareIcon aria-hidden="true" />
							<span className="d-btn-label">Stop</span>
						</Btn>
					)}
				</div>
			</div>
			<div
				ref={details.panel}
				id={detailsId}
				className="d-sh-details-panel"
				role="group"
				aria-label="Session details"
				hidden={!details.open}
			>
				<HeaderSlot agent={agent} part="details" narrow={narrow} />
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
				{agent.taskProgress && agent.taskProgress.total > 0 && (
					<span className="d-sh-prog">
						<span className="d-sh-prog-track" aria-hidden="true">
							<i
								style={{
									width: `${Math.min(100, Math.round((agent.taskProgress.done / agent.taskProgress.total) * 100))}%`,
								}}
							/>
						</span>
						{agent.taskProgress.done}/{agent.taskProgress.total}
					</span>
				)}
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
