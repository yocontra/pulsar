import { type ReactNode, useState } from "react";
import type { AgentRow } from "../api/types.ts";
import { readStorage, writeStorage } from "../base/storage.ts";
import type { useAgents } from "../data/hooks.ts";
import { harnessKey, harnessName } from "../ds/ui/agent-avatar.tsx";
import { activityLine } from "../lib/format.ts";
import { attention, nodes } from "../lib/store.ts";
import { AgentEmblem } from "./AgentEmblem.tsx";
import { moodOf } from "./emblem.ts";

// The agent wall, for the phone (AgentWall) and the desktop (RecentWork).

type WallView = "all" | "projects" | "tasks";

const VIEW_KEY = "pulsar.wallView";
const VIEW_OPTIONS = [
	{ value: "all", label: "All" },
	{ value: "projects", label: "Projects" },
	{ value: "tasks", label: "Tasks" },
] as const;

function readInitialView(): WallView {
	const v = readStorage(VIEW_KEY);
	return v === "projects" || v === "tasks" ? v : "all";
}

export function useWallView() {
	const [view, setView] = useState<WallView>(readInitialView);
	const changeView = (next: WallView) => {
		setView(next);
		writeStorage(VIEW_KEY, next);
	};
	return [view, changeView] as const;
}

export function mergeAgents(
	live: AgentRow[],
	fallback: AgentRow[],
): AgentRow[] {
	const byId = new Map<string, AgentRow>();
	for (const a of live) byId.set(a.id, a);
	if (byId.size === 0) {
		for (const a of fallback) byId.set(a.id, a);
		for (const n of nodes.values()) {
			if (n.kind === "agent" && n.agent && !byId.has(n.agent.id))
				byId.set(n.agent.id, n.agent);
		}
	}
	// Ensure any agent currently waiting in attention appears right away.
	for (const att of attention.value) {
		if (!byId.has(att.agent.id)) byId.set(att.agent.id, att.agent);
	}
	return [...byId.values()];
}

function isEarlier(a: AgentRow): boolean {
	return (
		Boolean(a.archived) ||
		Boolean(a.softArchived) ||
		a.state === "offline" ||
		a.state === "unknown"
	);
}

/** The groups of the All view that have an agent, newest agent first. */
export function bucketAgents(
	agents: AgentRow[],
	pinIds: ReadonlySet<string | undefined> = new Set(),
) {
	const needs: AgentRow[] = [];
	const pinned: AgentRow[] = [];
	const working: AgentRow[] = [];
	const done: AgentRow[] = [];
	const earlier: AgentRow[] = [];
	for (const a of agents) {
		if (!isEarlier(a) && a.state === "needs-you") needs.push(a);
		else if (pinIds.has(a.id)) pinned.push(a);
		else if (isEarlier(a)) earlier.push(a);
		else if (a.state === "busy") working.push(a);
		else done.push(a);
	}
	return [
		{ key: "needs", title: "Needs you", blue: true, items: needs },
		{ key: "pinned", title: "Pinned", blue: false, items: pinned },
		{ key: "working", title: "Working now", blue: false, items: working },
		{ key: "done", title: "Done", blue: false, items: done },
		{ key: "earlier", title: "Earlier", blue: false, items: earlier },
	]
		.filter((g) => g.items.length > 0)
		.map((g) => ({
			...g,
			items: g.items.sort((a, b) => b.lastSeen - a.lastSeen),
		}));
}

const rank = (a: AgentRow) =>
	isEarlier(a) ? 3 : a.state === "needs-you" ? 0 : a.state === "busy" ? 1 : 2;

/** The groups of the Projects view: waiting first, then the most open work. */
export function groupByProject(agents: AgentRow[]) {
	const byProject = new Map<string, AgentRow[]>();
	for (const a of agents) {
		const label = a.project?.trim() ?? "";
		const items = byProject.get(label);
		if (items) items.push(a);
		else byProject.set(label, [a]);
	}
	return [...byProject]
		.map(([label, items]) => ({
			label,
			open: items.filter((a) => rank(a) < 2).length,
			needs: items.some((a) => rank(a) === 0),
			lastSeen: Math.max(...items.map((a) => a.lastSeen)),
			items: items.sort((a, b) => rank(a) - rank(b) || b.lastSeen - a.lastSeen),
		}))
		.sort(
			(a, b) =>
				Number(b.needs) - Number(a.needs) ||
				b.open - a.open ||
				b.lastSeen - a.lastSeen,
		);
}

export function WallTabs({
	view,
	onChange,
	className,
}: {
	view: WallView;
	onChange: (view: WallView) => void;
	className: string;
}) {
	return (
		<div className={className} role="tablist" aria-label="Agent wall views">
			{VIEW_OPTIONS.map((o) => {
				const active = view === o.value;
				return (
					<button
						key={o.value}
						type="button"
						role="tab"
						aria-selected={active}
						className={`cw-seg-tab${active ? " is-active" : ""}`}
						onClick={() => onChange(o.value)}
					>
						{o.label}
					</button>
				);
			})}
		</div>
	);
}

export function WallMore({ q }: { q: ReturnType<typeof useAgents> }) {
	return (
		<div className="cw-more-wrap">
			<button
				type="button"
				className="cw-more-btn"
				disabled={q.isFetchingNextPage}
				onClick={() => void q.fetchNextPage()}
			>
				{q.isFetchingNextPage
					? "Loading…"
					: `Show more (${Math.max(0, q.total - q.items.length)})`}
			</button>
		</div>
	);
}

function stateWord(a: AgentRow): string {
	if (a.archived || a.softArchived) return "Closed";
	switch (a.state) {
		case "needs-you":
			return "Needs you";
		case "busy":
			return "Working";
		case "idle":
			return "Done";
		default:
			return "Offline";
	}
}

const previewLine = (a: AgentRow) =>
	a.state === "needs-you" && a.needsYou?.detail
		? a.needsYou.detail
		: activityLine(a, false);

export function tileLabel(a: AgentRow): string {
	const line = previewLine(a);
	return `${a.name}, ${stateWord(a)}${line ? `, ${line}` : ""}`;
}

/** The done part of a task in percent. `null` when it has no steps. */
export const taskPct = (p?: { done: number; total: number } | null) =>
	p && p.total > 0 ? Math.min(100, Math.round((p.done / p.total) * 100)) : null;

/** What is inside a tile. `age` comes from the clock of the shell. */
export function TileContent({
	agent: a,
	showMachine,
	age,
}: {
	agent: AgentRow;
	showMachine: boolean;
	age: ReactNode;
}) {
	const mood = moodOf(a);
	const need = mood === "waiting";
	const prog = a.taskProgress;
	const pct = taskPct(prog);
	const place = [a.project, showMachine ? a.machine : null]
		.filter(Boolean)
		.join(" @ ");
	return (
		<>
			<span className="cw-tile-top">
				<AgentEmblem id={a.id} mood={mood} size="md" />
				<span className="cw-tile-meta">
					{need && <span className="cw-dot" aria-hidden="true" />}
					{age}
				</span>
			</span>
			<span className="cw-tile-name">{a.name}</span>
			<span className="cw-tile-sub">
				<span
					className="cw-harness"
					style={{ color: `var(--ds-h-${harnessKey(a.harness)}-fg)` }}
				>
					{harnessName(a.harness)}
				</span>
				{place ? ` · ${place}` : ""}
			</span>
			<span className="cw-tile-state-row">
				<span className={`cw-tile-state${need ? " is-need" : ""}`}>
					{stateWord(a)}
				</span>
				{prog && prog.total > 0 ? (
					<span className="cw-tile-count">
						{prog.done}/{prog.total}
					</span>
				) : a.subagents && a.subagents.running > 0 ? (
					<span className="cw-tile-count">{a.subagents.running} sub</span>
				) : null}
			</span>
			{pct !== null && (
				<span className="cw-prog" aria-hidden="true">
					<i style={{ width: `${pct}%` }} />
				</span>
			)}
			<span className="cw-tile-line">{previewLine(a) || "Ready"}</span>
		</>
	);
}
