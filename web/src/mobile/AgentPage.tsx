import {
	ArrowLeftIcon,
	ArrowUpRightIcon,
	BookMarkedIcon,
	BookmarkIcon,
	ChartColumnIcon,
	CircleDotIcon,
	CircleStopIcon,
	CopyIcon,
	EllipsisIcon,
	FolderIcon,
	GitBranchIcon,
	GitForkIcon,
	GitPullRequestIcon,
	type LucideIcon,
	PinIcon,
	PinOffIcon,
	RepeatIcon,
	SearchIcon,
	Share2Icon,
	ShieldCheckIcon,
	TerminalIcon,
} from "lucide-react";
import {
	lazy as reactLazy,
	Suspense,
	useEffect,
	useRef,
	useState,
} from "react";
import type { AgentRow, Approval } from "../api/types.ts";
import { focusPrompt, promptOnScreen } from "../approval/focus.ts";
import { observer } from "../base/signals.ts";
import { ChangesButton } from "../changes/ChangesButton.tsx";
import { useChangesPeek } from "../changes/data.ts";
import { useAgent } from "../data/index.ts";
import { harnessKey } from "../ds/ui/agent-avatar.tsx";
import { Btn } from "../ds/ui/kit.tsx";
import { gitOffered, showGit } from "../features/git/open.ts";
import { openFind } from "../features/search/state.ts";
import { useSharing } from "../features/sharing/Sharing.tsx";
import { shortModel } from "../lib/format.ts";
import { lazy } from "../lib/lazy.tsx";
import { Slot } from "../lib/registry.tsx";
import { navigate, route } from "../lib/router.ts";
import {
	approvalItem,
	can,
	findAgent,
	hello,
	offlineView,
} from "../lib/store.ts";
import { showInactive, subagentsLabel } from "../lib/subagents.ts";
import { useMedia } from "../lib/use-media.ts";
import { AgentStatus, harnessName } from "../mobile-ui/agent-rows.tsx";
import { now } from "../mobile-ui/clock.ts";
import { IonButton, IonToolbar } from "../mobile-ui/ionic.ts";
import { Menu, type MenuItem } from "../mobile-ui/Menu.tsx";
import { openHandoff } from "../session/handoff.ts";
import SessionView from "../session/SessionView.tsx";
import { AgentBar } from "./AgentBar.tsx";
import { AgentEmblem } from "./AgentEmblem.tsx";
import { type ActionId, agentButtons } from "./actions.ts";
import { emblemCss, moodOf } from "./emblem.ts";
import { SubagentsSection } from "./SubagentsSection.tsx";
import { useMessageMenu } from "./use-message-menu.ts";

const NARROW_FIND = "(max-width: 400px)";
const NARROW_GIT = "(max-width: 360px)";

const ACTION_ICON: Record<ActionId, LucideIcon> = {
	files: FolderIcon,
	pr: GitPullRequestIcon,
	branch: GitForkIcon,
	repo: BookMarkedIcon,
	issue: CircleDotIcon,
	pin: PinIcon,
	unpin: PinOffIcon,
	mode: RepeatIcon,
	copy: CopyIcon,
	stop: CircleStopIcon,
};
const menuIcon = (I: LucideIcon) => <I className="size-5" aria-hidden="true" />;

const UsageSheet = lazy<{ agentId: string; onClose: () => void }>(
	() => import("../usage/SessionUsageSheet.tsx"),
	undefined,
	{ layer: true },
);

const AgentControlPanels = reactLazy(
	() => import("../features/control/AgentControlPanels.tsx"),
);

const TerminalDrawer = reactLazy(
	() => import("../terminal/TerminalDrawer.tsx"),
);

const LINEAGE_VERB = {
	fork: "Forked from",
	spawn: "Spawned by",
	handoff: "Handed off from",
} as const;
const lineageText = (l: NonNullable<AgentRow["lineage"]>) =>
	`${LINEAGE_VERB[l.kind]} ${l.parentName ?? l.parentId}`;

const MoreMenu = observer(function MoreMenu({
	a,
	onOpenTerminal,
}: {
	a: AgentRow | null;
	onOpenTerminal?: () => void;
}) {
	const [open, setOpen] = useState(false);
	const [usageId, setUsageId] = useState<string | null>(null);
	const [controlMode, setControlMode] = useState<
		"scripts" | "fork" | "checkpoints" | null
	>(null);
	const [archiving, setArchiving] = useState(false);
	const btn = useRef<HTMLIonButtonElement | null>(null);
	const inRepo = !!useChangesPeek(a?.archived ? "" : (a?.id ?? "")).data
		?.available;
	const gitInMore = useMedia(NARROW_GIT);
	const findInMore = useMedia(NARROW_FIND);
	const sharing = useSharing(a);
	const [section, setSection] = useState<
		"Session" | "Project" | "Sharing" | null
	>(null);
	const main: MenuItem[] = [];
	const last: MenuItem[] = [];
	const groups: Record<NonNullable<typeof section>, MenuItem[]> = {
		Session: [],
		Project: [],
		Sharing: [],
	};
	const toggleArchive = async (target: AgentRow) => {
		if (archiving) return;
		setArchiving(true);
		try {
			const { toggleAgentArchive } = await import(
				"../features/control/AgentControlPanels.tsx"
			);
			await toggleAgentArchive(target);
		} finally {
			setArchiving(false);
		}
	};
	if (sharing)
		groups.Sharing.push({
			label: sharing.shared ? "Stop sharing" : "Share session",
			icon: menuIcon(Share2Icon),
			disabled: sharing.busy,
			onSelect: () => void sharing.change(),
		});
	if (sharing?.protect)
		groups.Sharing.push({
			label: "Make sensitive",
			icon: menuIcon(Share2Icon),
			disabled: sharing.busy,
			onSelect: () => void sharing.protect?.(),
		});
	if (a && hello.value && !hello.value.sharedAccess)
		main.push({
			label: "Open desktop",
			icon: menuIcon(ArrowUpRightIcon),
			onSelect: () =>
				navigate({
					view: "settings",
					section:
						a.machineId === hello.peek()?.machineId
							? "machines"
							: `desktop:${a.machineId}`,
				}),
		});
	if (a && gitInMore && gitOffered.value.has(a.id))
		groups.Project.push({
			label: "Git",
			disabled: !gitOffered.value.get(a.id),
			icon: menuIcon(GitBranchIcon),
			onSelect: () => showGit(a.id),
		});
	if (a && !a.archived && !a.id.includes("/sub:")) {
		if (a.cwd) {
			groups.Project.push({
				label: "Scripts",
				icon: menuIcon(TerminalIcon),
				onSelect: () => setControlMode("scripts"),
			});
			groups.Project.push({
				label: "Checkpoints & rewind",
				icon: menuIcon(BookmarkIcon),
				onSelect: () => setControlMode("checkpoints"),
			});
		}
		groups.Session.push({
			label: "Fork",
			icon: menuIcon(GitForkIcon),
			onSelect: () => setControlMode("fork"),
		});
	}
	if (a && can("usage") && !a.id.includes("/sub:"))
		groups.Session.push({
			label: "Session usage",
			icon: menuIcon(ChartColumnIcon),
			onSelect: () => setUsageId(a.id),
		});
	if (a && can("send") && a.hasTranscript && a.sessionFrom !== "folder")
		main.push({
			label: "Hand off",
			icon: menuIcon(ArrowUpRightIcon),
			onSelect: () => openHandoff(a.id),
		});
	if (a && can("rooms") && !a.archived && !a.id.includes("/sub:"))
		groups.Session.push({
			label: "Request review",
			icon: menuIcon(ArrowUpRightIcon),
			onSelect: () =>
				navigate({
					view: "page",
					name: "rooms",
					params: { action: "advisor", subject: a.id },
				}),
		});
	if (a && findInMore)
		main.unshift({
			label: "Find in messages",
			icon: menuIcon(SearchIcon),
			disabled: !can("search") || !a.hasTranscript,
			onSelect: () => openFind(a.id, "", null, btn.current),
		});
	if (a && !a.archived && (a.cwd || a.tmux) && onOpenTerminal)
		groups.Project.unshift({
			label: "Terminal",
			icon: menuIcon(TerminalIcon),
			onSelect: onOpenTerminal,
		});
	if (a)
		for (const b of agentButtons(a, inRepo)) {
			const target =
				b.kind === "stop"
					? last
					: ["files", "pr", "repo", "branch", "issue"].includes(b.kind)
						? groups.Project
						: groups.Session;
			const item: MenuItem = {
				label: b.text,
				icon: menuIcon(ACTION_ICON[b.kind]),
				destructive: b.role === "destructive",
				disabled: b.disabled,
				onSelect: () => b.handler?.(),
			};
			if (["pin", "unpin", "mode", "files"].includes(b.kind))
				target.unshift(item);
			else target.push(item);
		}
	if (a && (!a.archived || a.softArchived) && !a.id.includes("/sub:"))
		groups.Session.push({
			label: a.softArchived ? "Unarchive" : "Archive",
			icon: menuIcon(a.softArchived ? ArrowUpRightIcon : FolderIcon),
			disabled: archiving,
			onSelect: () => void toggleArchive(a),
		});
	const groupIcons = {
		Session: FolderIcon,
		Project: GitBranchIcon,
		Sharing: Share2Icon,
	};
	for (const name of ["Session", "Project", "Sharing"] as const) {
		const group = groups[name];
		if (group.length === 1) main.push(group[0]!);
		else if (group.length > 1)
			main.push({
				label: `${name}…`,
				icon: menuIcon(groupIcons[name]),
				navigate: true,
				onSelect: () => setSection(name),
			});
	}
	const items = section
		? [
				{
					label: "Back",
					icon: menuIcon(ArrowLeftIcon),
					navigate: true,
					onSelect: () => setSection(null),
				},
				...groups[section],
			]
		: [...main, ...last];
	return (
		<>
			<IonButton
				ref={btn}
				aria-label="More"
				aria-haspopup="menu"
				aria-expanded={open}
				disabled={!a}
				onClick={() => {
					setSection(null);
					setOpen(true);
				}}
			>
				<EllipsisIcon aria-hidden="true" />
			</IonButton>
			{usageId && a?.id === usageId && (
				<UsageSheet agentId={usageId} onClose={() => setUsageId(null)} />
			)}
			{controlMode && a && (
				<Suspense fallback={null}>
					<AgentControlPanels
						agent={a}
						mode={controlMode}
						mobile
						onClose={() => setControlMode(null)}
					/>
				</Suspense>
			)}
			{a && (
				<Menu
					open={open}
					onClose={() => setOpen(false)}
					target={btn}
					items={items}
					label={section ?? `${a.name} actions`}
				/>
			)}
		</>
	);
});

const AgentConvHeader = observer(function AgentConvHeader({
	a,
}: {
	a: AgentRow;
}) {
	const mood = moodOf(a);
	const hk = harnessKey(a.harness);
	const hue = emblemCss(a.id);
	const prog = a.taskProgress;
	const pct =
		prog && prog.total > 0
			? Math.min(100, Math.round((prog.done / prog.total) * 100))
			: null;
	const showMachine = (hello.value?.machines ?? 1) > 1 && Boolean(a.machine);
	return (
		<IonToolbar className="cw-conv-bar">
			<div
				className="cw-conv-head"
				style={{ "--tile-hue": hue } as React.CSSProperties}
			>
				<AgentEmblem id={a.id} mood={mood} size="sm" />
				<div className="cw-conv-meta">
					<p className="cw-conv-line">
						{offlineView() ? (
							<em>Saved copy</em>
						) : (
							<AgentStatus a={a} reason short />
						)}
						<span> · </span>
						<span style={{ color: `var(--ds-h-${hk}-fg)` }}>
							{harnessName(a.harness)}
						</span>
						{a.project ? ` · ${a.project}` : ""}
						{showMachine ? ` @ ${a.machine}` : ""}
					</p>
					{pct !== null && prog ? (
						<div className="cw-conv-prog">
							<span className="cw-prog" aria-hidden="true">
								<i style={{ width: `${pct}%` }} />
							</span>
							<small>
								{prog.done} of {prog.total} tasks
							</small>
						</div>
					) : a.model ? (
						<small className="cw-conv-model">{shortModel(a.model)}</small>
					) : null}
				</div>
			</div>
		</IonToolbar>
	);
});

const ApprovalBanner = observer(function ApprovalBanner({
	id,
}: {
	id: string;
}) {
	const att = approvalItem(id);
	const pending =
		att?.approval?.state === "pending" && att.approval.expiresAt > now.value;
	const deep = route.value.view === "approval" && route.value.id === id;
	useEffect(() => {
		if (deep && pending) focusPrompt(id, route.peek());
	}, [deep, pending, id]);
	if (!pending || !att?.approval || promptOnScreen.value === id) return null;
	return (
		<IonToolbar className="p-approval-bar">
			<Btn
				cls="p-approval-banner"
				onClick={() => focusPrompt(id, route.peek())}
			>
				<span className="p-icon is-needs" aria-hidden="true">
					<ShieldCheckIcon />
				</span>
				<span className="p-ab-text">
					<strong>
						{att.approval.prompt ? "Answer needed" : "Approval needed"}
					</strong>
					<span>{bannerDetail(att.approval)}</span>
				</span>
				<span className="p-ab-cta">Review</span>
			</Btn>
		</IonToolbar>
	);
});

function AgentPageImpl({ id }: { id: string }) {
	const [checkpointsOpen, setCheckpointsOpen] = useState(false);
	const [termOpen, setTermOpen] = useState(false);
	const [termNonce, setTermNonce] = useState(0);
	const [termMode, setTermMode] = useState<"attach" | "shell" | null>(null);
	const live = useAgent(id);
	const a = live.data ?? findAgent(id);
	// No agent and the read failed: the page shows why, so the bar offers no
	// actions that need an agent.
	const missing = !a && live.isError;
	const openMobileTerminal = () => {
		setTermNonce((n) => n + 1);
		setTermMode(null);
		setTermOpen(true);
	};
	const messageMenu = useMessageMenu(
		id,
		a && !a.archived && !a.id.includes("/sub:") && a.cwd
			? () => setCheckpointsOpen(true)
			: undefined,
	);
	return (
		<>
			<AgentBar
				route={{ view: "agent", id }}
				name={a?.name ?? (missing ? "Agent not available" : "Agent")}
				end={
					a?.archived ? (
						<Slot name="archive.header" agent={a} mobile />
					) : missing ? null : (
						<>
							{a && <Slot name="session.header" agent={a} mobile />}
							<ChangesButton id={id} />
							<MoreMenu a={a} onOpenTerminal={openMobileTerminal} />
						</>
					)
				}
				below={
					<>
						{a && <AgentConvHeader a={a} />}
						{a?.lineage && (
							<IonToolbar className="p-subs-bar">
								<div className="p-lineage-row">
									<Btn
										cls="p-lineage"
										onClick={() =>
											navigate({ view: "agent", id: a.lineage!.parentId })
										}
									>
										<GitForkIcon aria-hidden="true" />
										<span>{lineageText(a.lineage)}</span>
									</Btn>
								</div>
							</IonToolbar>
						)}
						{subagentsLabel(
							a?.subagents,
							Boolean(a?.archived) || showInactive.value,
						) && <SubagentsSection agentId={id} archived={a?.archived} />}
						<ApprovalBanner id={id} />
					</>
				}
			/>
			<div
				className="p-agent"
				style={
					a
						? ({ "--tile-hue": emblemCss(a.id) } as React.CSSProperties)
						: undefined
				}
				{...messageMenu}
			>
				<SessionView id={id} mobile />
			</div>
			{checkpointsOpen && a && (
				<Suspense fallback={null}>
					<AgentControlPanels
						agent={a}
						mode="checkpoints"
						mobile
						onClose={() => setCheckpointsOpen(false)}
					/>
				</Suspense>
			)}
			{termOpen && a && !a.archived && (a.cwd || a.tmux) && (
				<div
					className="fixed inset-0 z-[500] flex flex-col bg-[var(--ds-term-bg)]"
					role="dialog"
					aria-label={`Terminal for ${a.name}`}
				>
					<Suspense
						fallback={
							<p className="p-4 text-[var(--ds-term-text)]">
								Opening the terminal…
							</p>
						}
					>
						<TerminalDrawer
							agentId={a.id}
							mode={termMode ?? "attach"}
							onMode={setTermMode}
							nonce={termNonce}
							mobile
							onClose={() => setTermOpen(false)}
						/>
					</Suspense>
				</div>
			)}
		</>
	);
}

function bannerDetail(ap: Approval): string {
	const p = ap.prompt;
	if (!p) return ap.tool;
	if (p.kind === "question")
		return p.title ?? p.questions[0]?.question ?? "Question";
	if (p.kind === "plan") return "Plan review";
	return p.title;
}

export default observer(AgentPageImpl);

export { default as SubagentPage } from "./SubagentPage.tsx";
