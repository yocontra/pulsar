/**
 * An agent: its conversation, the composer in a floating dock, and a bar
 * with the agent's name and live status (AgentBar). The bar's actions:
 * git, Find, Changes and More; at 400 px or less Find moves into More (the
 * title gets the room), and at 360 px or less git does too. A prompt waiting on it shows inline in the
 * conversation; the banner brings it into view.
 */

import {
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
import { ChangesButton } from "../changes/ChangesButton.tsx";
import { useChangesPeek } from "../changes/data.ts";
import { useAgent } from "../data/index.ts";
import { gitOffered, showGit } from "../features/git/open.ts";
import { openFind } from "../features/search/state.ts";
import { useSharing } from "../features/sharing/register.tsx";
import { shortModel } from "../lib/format.ts";
import { lazy } from "../lib/lazy.tsx";
import { Slot } from "../lib/registry.tsx";
import { navigate, route } from "../lib/router.ts";
import { observer } from "../lib/signals.ts";
import { approvalItem, can, findAgent } from "../lib/store.ts";
import { showInactive, subagentsLabel } from "../lib/subagents.ts";
import SessionView from "../session/SessionView.tsx";
import { AgentBar, useUnderGlass } from "./AgentBar.tsx";
import { type ActionId, agentButtons } from "./actions.ts";
import { now } from "./clock.ts";
import { IonButton, IonContent, IonToolbar } from "./ionic.ts";
import { isMaterial } from "./platform.ts";
import { AgentStatus, harnessName } from "./rows.tsx";
import { SubagentsSection } from "./SubagentsSection.tsx";
import { Menu, type MenuItem } from "./ui/Menu.tsx";
import { useMessageMenu } from "./use-message-menu.ts";

/**
 * The bar gives its title the room: at 400 px or less Find moves into More,
 * and at 380 px or less git does too. Changes stays in the bar when available.
 */
const NARROW_FIND = "(max-width: 400px)";
const NARROW_GIT = "(max-width: 380px)";

function useMedia(q: string) {
	const [on, setOn] = useState(() => matchMedia(q).matches);
	useEffect(() => {
		const mq = matchMedia(q);
		const change = () => setOn(mq.matches);
		mq.addEventListener("change", change);
		return () => mq.removeEventListener("change", change);
	}, [q]);
	return on;
}

/** The ••• menu's icons: one per action, the + menu's size. */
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

/** The ••• button and its menu (a Konsta popover anchored to it). */
const MoreMenu = observer(function MoreMenu({ a }: { a: AgentRow | null }) {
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
	const items: MenuItem[] = [];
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
		items.push({
			label: sharing.shared ? "Make personal" : "Share session",
			icon: menuIcon(Share2Icon),
			disabled: sharing.busy,
			onSelect: () => void sharing.change(),
		});
	if (a && gitInMore && gitOffered.value.has(a.id))
		items.push({
			label: "Git",
			disabled: !gitOffered.value.get(a.id),
			icon: menuIcon(GitBranchIcon),
			onSelect: () => showGit(a.id),
		});
	if (a && !a.archived && !a.id.includes("/sub:")) {
		if (a.cwd) {
			items.push({
				label: "Scripts",
				icon: menuIcon(TerminalIcon),
				onSelect: () => setControlMode("scripts"),
			});
			items.push({
				label: "Checkpoints & rewind",
				icon: menuIcon(BookmarkIcon),
				onSelect: () => setControlMode("checkpoints"),
			});
		}
		items.push({
			label: "Fork",
			icon: menuIcon(GitForkIcon),
			onSelect: () => setControlMode("fork"),
		});
	}
	if (a && (!a.archived || a.softArchived) && !a.id.includes("/sub:"))
		items.push({
			label: a.softArchived ? "Unarchive" : "Archive",
			icon: menuIcon(a.softArchived ? ArrowUpRightIcon : FolderIcon),
			disabled: archiving,
			onSelect: () => void toggleArchive(a),
		});
	if (a && can("usage") && !a.id.includes("/sub:"))
		items.push({
			label: "Session usage",
			icon: menuIcon(ChartColumnIcon),
			onSelect: () => setUsageId(a.id),
		});
	if (a && findInMore)
		items.push({
			label: "Find in Messages",
			icon: menuIcon(SearchIcon),
			disabled: !can("search") || !a.hasTranscript,
			onSelect: () => openFind(a.id, "", null, btn.current),
		});
	if (a)
		for (const b of agentButtons(a, inRepo))
			items.push({
				label: b.text,
				icon: menuIcon(ACTION_ICON[b.kind]),
				destructive: b.role === "destructive",
				disabled: b.disabled,
				onSelect: () => b.handler?.(),
			});
	return (
		<>
			<IonButton
				ref={btn}
				aria-label="More"
				aria-haspopup="menu"
				aria-expanded={open}
				disabled={!a}
				onClick={() => setOpen(true)}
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
					label={`${a.name} actions`}
				/>
			)}
		</>
	);
});

/** Isolated clock observer so the 15 s tick doesn't re-render the whole page. */
const ApprovalBanner = observer(function ApprovalBanner({
	id,
}: {
	id: string;
}) {
	const att = approvalItem(id);
	// An expired prompt no longer waits on the app: its card says so, and
	// the banner goes (the shared clock ticks every 15 s).
	const pending =
		att?.approval?.state === "pending" && att.approval.expiresAt > now.value;
	// A deep link (`#/approval/<id>`, a push): the card in view and focused.
	const deep = route.value.view === "approval" && route.value.id === id;
	useEffect(() => {
		if (deep && pending) focusPrompt(id, route.peek());
	}, [deep, pending, id]);
	if (!pending || !att?.approval || promptOnScreen.value === id) return null;
	return (
		<IonToolbar className="p-approval-bar">
			<button
				type="button"
				className="p-approval-banner"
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
			</button>
		</IonToolbar>
	);
});

function AgentPageImpl({ id }: { id: string }) {
	const [checkpointsOpen, setCheckpointsOpen] = useState(false);
	const content = useRef<HTMLIonContentElement | null>(null);
	useUnderGlass(content);
	const a = useAgent(id).data ?? findAgent(id);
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
				name={a?.name ?? "Agent"}
				sub={
					a && (
						<>
							<AgentStatus a={a} reason short />
							<span className="p-nav-sub-more">
								{a.model
									? ` · ${shortModel(a.model)}`
									: ` · ${harnessName(a.harness)}`}
								{a.capabilities?.surface === "managed-acp" && " · ACP"}
								{a.capabilities?.host &&
									` · ${harnessName(a.capabilities.host)}`}
							</span>
						</>
					)
				}
				end={
					a?.archived ? (
						<Slot name="archive.header" agent={a} mobile />
					) : (
						<>
							{a && <Slot name="session.header" agent={a} mobile />}
							<ChangesButton id={id} />
							<MoreMenu a={a} />
						</>
					)
				}
				below={
					<>
						{a?.lineage && (
							<IonToolbar className="p-subs-bar">
								<div className="px-3 pb-1.5">
									<button
										type="button"
										className="inline-flex max-w-full items-center gap-1.5 rounded-full border border-[var(--ds-control-border)] bg-[var(--ds-control)] px-2.5 py-1 text-xs font-medium text-[var(--ds-text-2)] active:bg-[var(--ds-control-hover)]"
										onClick={() =>
											navigate({ view: "agent", id: a.lineage!.parentId })
										}
									>
										<GitForkIcon
											className="size-3 shrink-0"
											aria-hidden="true"
										/>
										<span className="truncate">{lineageText(a.lineage)}</span>
									</button>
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
			<IonContent
				ref={content}
				scrollY={false}
				fullscreen={!isMaterial}
				className="p-plain p-agent"
			>
				<div className="p-agent-body" {...messageMenu}>
					<SessionView id={id} mobile />
				</div>
			</IonContent>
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
		</>
	);
}

/**
 * The banner's second line: the tool an approval runs, or what a question
 * or dialog asks (never its tool name, `AskUserQuestion` or `ui.confirm`).
 */
function bannerDetail(ap: Approval): string {
	const p = ap.prompt;
	if (!p) return ap.tool;
	if (p.kind === "question")
		return p.title ?? p.questions[0]?.question ?? "Question";
	if (p.kind === "plan") return "Plan review";
	return p.title;
}

export default observer(AgentPageImpl);

/** The subagent page lives in this chunk too (pages.tsx loads it from here). */
export { default as SubagentPage } from "./SubagentPage.tsx";
