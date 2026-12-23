import {
	ChevronRightIcon,
	EllipsisIcon,
	FolderIcon,
	LaptopIcon,
	MegaphoneIcon,
	MonitorOffIcon,
	PinIcon,
} from "lucide-react";
import { lazy, Suspense, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { AgentRow, AttentionItem, TreeNode } from "../api/types.ts";
import {
	attentionAction,
	attentionTarget,
	attentionType,
} from "../approval/attention.ts";
import { terminalTitle } from "../approval/terminal.ts";
import { Btn } from "../components/ui/kit.tsx";
import { useNow } from "../data/clock.ts";
import { AgentAvatar } from "../ds/ui/agent-avatar.tsx";
import { Skeleton } from "../ds/ui/skeleton.tsx";
import { AgentStatus, NeedsBadge } from "../ds/ui/status.tsx";
import { issueOf } from "../features/issues/open.ts";
import {
	activityLine,
	age,
	fullDate,
	plural,
	rollupOf,
	sentence,
	stateLabel,
} from "../lib/format.ts";
import { route } from "../lib/router.ts";
import { observer, signal } from "../lib/signals.ts";
import {
	expanded,
	hello,
	nodes,
	selection,
	toggleExpanded,
	toggleSelect,
} from "../lib/store.ts";
import { SubagentsToggle, SubagentTreeRow } from "./SubagentTreeRows.tsx";
import { openNode, openRow, type RowViewProps } from "./Tree.tsx";

export const indent = (depth: number) => 4 + depth * 18;

const REACH: Record<string, string> = {
	"daemon-down": "Offline",
	upgrade: "Update Pulsar",
};

export function reachText(n: TreeNode): string | null {
	if (n.kind !== "machine") return null;
	if (n.link === "asleep") return n.reason ? sentence(n.reason) : "Asleep";
	return (n.link && REACH[n.link]) || null;
}

export function needsLine(i: AttentionItem) {
	const type = attentionType(i);
	if (type === "terminal") return terminalTitle(i.agent.machine);
	if (type !== "permission") return i.title;
	const tool = i.approval?.tool;
	if (tool) return `Wants to run ${tool}`;
	return i.agent.needsYou?.detail ?? "Waiting for your approval";
}

function a11yState(a: AgentRow) {
	switch (a.state) {
		case "needs-you":
			return a.needsYou?.reason === "approval"
				? "needs approval"
				: a.needsYou?.reason === "terminal"
					? "waiting in the terminal"
					: "asked you";
		case "idle":
			return stateLabel("idle", a.stateSince);
		default:
			return a.state;
	}
}

function currentId() {
	const r = route.value;
	if (
		r.view === "agent" ||
		r.view === "subagent" ||
		r.view === "approval" ||
		r.view === "node" ||
		r.view === "changes"
	)
		return r.id;
	return null;
}

const ArchivedTreeSection = lazy(() =>
	import("../features/control/ArchiveTray.tsx").then((m) => ({
		default: m.ArchivedTreeSection,
	})),
);

const mountedOwners = new Set<symbol>();
const activeOwner = signal<symbol | null>(null);

function RowViewImpl({ row, focused, onContext }: RowViewProps) {
	const sym = useRef<symbol | null>(null);
	if (!sym.current) sym.current = Symbol();
	const [treeEl, setTreeEl] = useState<Element | null>(null);
	useEffect(() => {
		const s = sym.current!;
		mountedOwners.add(s);
		if (!activeOwner.peek()) activeOwner.value = s;
		setTreeEl(document.querySelector(".tree.tree-desktop"));
		return () => {
			mountedOwners.delete(s);
			if (activeOwner.peek() === s) {
				activeOwner.value = mountedOwners.values().next().value ?? null;
			}
		};
	}, []);
	const cur = currentId();
	const portal =
		activeOwner.value === sym.current && treeEl && hello.value
			? createPortal(
					<Suspense fallback={null}>
						<ArchivedTreeSection currentId={cur} />
					</Suspense>,
					treeEl,
				)
			: null;

	const now = useNow();
	const cls = focused ? " focused" : "";
	let content: React.ReactNode = null;
	switch (row.t) {
		case "section":
			if (row.key === "s-all")
				content = (
					<div className="d-section" role="presentation">
						<span>Machines</span>
					</div>
				);
			else
				content = (
					<div className="d-section" role="presentation">
						<span>{row.label}</span>
						{row.key === "s-needs" && row.count !== undefined && (
							<NeedsBadge
								count={row.count}
								label={`${row.count} waiting on you`}
							/>
						)}
						{row.more && row.count !== undefined && row.count > 3 && (
							<Btn cls="d-section-more" onClick={row.more}>
								View all
							</Btn>
						)}
					</div>
				);
			break;
		case "attn": {
			const a = row.item.agent;
			content = (
				<button
					type="button"
					className={`d-row d-two attn${cls}${cur === attentionTarget(row.item) ? " current" : ""}`}
					style={{ paddingLeft: indent(0) + 6 }}
					onClick={() => openRow(row)}
					aria-label={`${attentionAction(row.item)}, ${a.name} on ${a.machine}, ${row.item.title}`}
				>
					<AgentAvatar harness={a.harness} size="md" />
					<span className="d-lines">
						<span className="d-line1">
							<span className="d-name" title={`${a.name} on ${a.machine}`}>
								{a.name}
							</span>
							<span className="d-trail" title={fullDate(row.item.createdAt)}>
								{age(row.item.createdAt, now)}
							</span>
						</span>
						<span className="d-line2 d-needs-line" title={needsLine(row.item)}>
							{needsLine(row.item)}
						</span>
					</span>
				</button>
			);
			break;
		}
		case "recent":
			content = null;
			break;
		case "pin": {
			const n = nodes.get(row.pin.id);
			const r = n ? rollupOf(n) : null;
			const target = row.pin.agentId ?? row.pin.id;
			const pinLabel =
				row.pin.kind === "agent"
					? row.pin.name
					: row.pin.selector
							.replace(/machine=|project=/g, "")
							.replace(" ", " / ");
			content = (
				<button
					type="button"
					className={`d-row pin${cls}${cur === target ? " current" : ""}`}
					style={{ paddingLeft: indent(0) + 6 }}
					onClick={() => openRow(row)}
				>
					<PinIcon className="d-ico" />
					<span className="d-name" title={pinLabel}>
						{pinLabel}
					</span>
					<span className="d-trail">
						{r && (
							<NeedsBadge
								count={r.needsYou}
								label={`${r.needsYou} waiting on you`}
							/>
						)}
					</span>
				</button>
			);
			break;
		}
		case "loading":
			content = (
				<SkeletonRow
					depth={row.depth}
					width={SKELETON_WIDTHS[(row.i ?? 0) % SKELETON_WIDTHS.length]}
				/>
			);
			break;
		case "more":
			content = (
				<button
					type="button"
					className={`d-row more${cls}`}
					style={{ paddingLeft: indent(row.depth) + 26 }}
					onClick={() => openRow(row)}
				>
					<span className="d-more">
						{row.loading
							? "Loading…"
							: `Show ${plural(Math.max(0, row.remaining), "more", "more")}`}
					</span>
				</button>
			);
			break;
		case "offline":
			content = (
				<div
					className={`d-row offline-group is-offline${cls}`}
					style={{ paddingLeft: indent(0) }}
				>
					<Btn
						cls="chev"
						aria-expanded={row.open}
						aria-label={`${row.open ? "Collapse" : "Expand"} offline machines`}
						title={`${row.open ? "Collapse" : "Expand"} offline machines`}
						onClick={() => openRow(row)}
						tabIndex={-1}
					>
						<ChevronRightIcon />
					</Btn>
					<Btn
						cls="row-main"
						onClick={() => openRow(row)}
						aria-expanded={row.open}
					>
						<MonitorOffIcon className="d-ico" />
						<span className="d-name">
							{plural(row.count, "offline machine")}
						</span>
					</Btn>
				</div>
			);
			break;
		case "subs":
			content = <SubagentsToggle row={row} focused={focused} />;
			break;
		case "sub":
			content = (
				<SubagentTreeRow
					row={row}
					focused={focused}
					current={cur === row.sub.id}
				/>
			);
			break;
		case "node":
			content = (
				<NodeRow
					needsBadge={row.needsBadge}
					id={row.id}
					depth={row.depth}
					focused={focused}
					current={cur === row.id || cur === nodes.get(row.id)?.agent?.id}
					onContext={onContext}
				/>
			);
			break;
	}
	return (
		<>
			{content}
			{portal}
		</>
	);
}

const SKELETON_WIDTHS = [0.42, 0.3, 0.5, 0.36, 0.46, 0.28, 0.4, 0.34];

export function SkeletonRow({
	depth,
	width = 0.55,
}: {
	depth: number;
	width?: number;
}) {
	return (
		<div
			className="d-row d-skel-row"
			style={{ paddingLeft: indent(depth) }}
			aria-hidden="true"
		>
			<span className="chev-space" />
			<Skeleton data-shine="" className="d-skel-ico" />
			<Skeleton
				data-shine=""
				style={{ height: 10, width: `${Math.round(width * 100)}%` }}
			/>
		</div>
	);
}

function NodeRowImpl({
	needsBadge,
	id,
	depth,
	focused,
	current,
	onContext,
}: {
	id: string;
	depth: number;
	focused: boolean;
	current: boolean;
	onContext?: (e: React.MouseEvent, n: TreeNode) => void;
	needsBadge: number;
}) {
	useNow();
	const n = nodes.get(id);
	if (!n) return null;
	const open = expanded.value.has(id);
	const pad = { paddingLeft: `${indent(depth)}px` };
	const state = `${focused ? " focused" : ""}${current ? " current" : ""}`;
	const ctx = (e: React.MouseEvent) => {
		if (!onContext) return;
		e.preventDefault();
		onContext(e, n);
	};
	// The same menu as a right click, opened under the button.
	const more = onContext && (
		<Btn
			cls="d-row-act"
			aria-haspopup="menu"
			aria-label={`More actions for ${n.label}`}
			title="More actions"
			tabIndex={-1}
			onClick={(e) => {
				e.stopPropagation();
				const r = e.currentTarget.getBoundingClientRect();
				onContext(
					{ clientX: r.left, clientY: r.bottom + 2 } as React.MouseEvent,
					n,
				);
			}}
		>
			<EllipsisIcon aria-hidden="true" />
		</Btn>
	);
	if (n.kind === "agent" && n.agent) {
		const a = n.agent;
		const selected = selection.value.has(a.id);
		const click = (e: React.MouseEvent) => {
			if (e.metaKey || e.ctrlKey || e.shiftKey) {
				toggleSelect(a.id);
				return;
			}
			openNode(n);
		};
		const line = activityLine(a);
		const issue = issueOf(a);
		return (
			<div
				className={`d-row d-two node agent${state}${selected ? " selected" : ""}`}
				style={pad}
				role="treeitem"
				tabIndex={-1}
				aria-level={depth + 1}
				aria-selected={selected}
				aria-current={current ? "page" : undefined}
				aria-label={`${a.name}, ${a11yState(a)}${issue ? `, issue #${issue}` : ""}${a.activity ? `, ${a.activity}` : ""}`}
				data-agent={a.id}
				onContextMenu={ctx}
			>
				<Btn cls="row-main" onClick={click}>
					<AgentAvatar harness={a.harness} size="md" />
					<span className="d-lines">
						<span className="d-line1">
							<span className="d-name" title={`${a.name} on ${a.machine}`}>
								{a.name}
							</span>
							<span className="d-trail">
								<AgentStatus
									state={a.state}
									since={a.stateSince}
									variant={a.state === "needs-you" ? "soft" : "plain"}
									className="d-row-status"
								/>
							</span>
						</span>
						<span className="d-line2" title={line}>
							{issue && <span className="d-issue">#{issue}</span>}
							{line}
						</span>
					</span>
				</Btn>
				{more && <span className="d-row-acts">{more}</span>}
			</div>
		);
	}
	const r = rollupOf(n);
	const reach = reachText(n);
	const offline = r.agents > 0 && r.offline === r.agents;
	const toggle = (e: React.SyntheticEvent) => {
		e.stopPropagation();
		toggleExpanded(id);
	};
	const Icon = n.kind === "machine" ? LaptopIcon : FolderIcon;
	return (
		<div
			className={`d-row node ${n.kind}${state}${offline || reach ? " is-offline" : ""}`}
			style={pad}
			role="treeitem"
			tabIndex={-1}
			aria-level={depth + 1}
			aria-expanded={open}
			aria-label={nodeLabel(n, open, reach, needsBadge)}
			data-node={id}
			onContextMenu={ctx}
		>
			<Btn
				cls="chev"
				aria-label={`${open ? "Collapse" : "Expand"} ${n.label}`}
				title={`${open ? "Collapse" : "Expand"} ${n.label}`}
				aria-expanded={open}
				onClick={toggle}
				tabIndex={-1}
			>
				<ChevronRightIcon />
			</Btn>
			<Btn cls="row-main" aria-expanded={open} onClick={toggle}>
				<Icon className="d-ico" />
				<span className="d-name" title={n.label}>
					{n.label}
				</span>
				<span className="d-trail">
					{needsBadge > 0 ? (
						<NeedsBadge
							count={needsBadge}
							label={`${needsBadge} waiting on you`}
						/>
					) : (
						reach && <span className="d-reach">{reach}</span>
					)}
				</span>
			</Btn>
			<span className="d-row-acts">
				<Btn
					cls="d-row-act"
					aria-label={`Message everyone ${n.kind === "machine" ? "on" : "in"} ${n.label}`}
					title={`Message everyone ${n.kind === "machine" ? "on" : "in"} ${n.label}`}
					tabIndex={-1}
					onClick={(e) => {
						e.stopPropagation();
						openNode(n);
					}}
				>
					<MegaphoneIcon aria-hidden="true" />
				</Btn>
				{more}
			</span>
		</div>
	);
}

function nodeLabel(
	n: TreeNode,
	open: boolean,
	reach: string | null,
	needsBadge: number,
) {
	const parts = [n.label, n.kind];
	if (needsBadge) parts.push(`${plural(needsBadge, "agent")} waiting on you`);
	if (reach) parts.push(reach);
	parts.push(open ? "expanded" : "collapsed");
	return parts.join(", ");
}

const NodeRow = observer(NodeRowImpl);
export const DesktopRow = observer(RowViewImpl);
