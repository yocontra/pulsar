import { ChevronRightIcon, CloudIcon, MessagesSquareIcon } from "lucide-react";
import { useMemo, useState } from "react";
import type { AgentRow } from "../api/types.ts";
import { observer } from "../base/signals.ts";
import { readStorage, writeStorage } from "../base/storage.ts";
import { useRecentWork } from "../components/recentWork.ts";
import { useNow } from "../data/clock.ts";
import { useAgents } from "../data/hooks.ts";
import { EmptyState, ErrorState, LoadingRows } from "../ds/index.ts";
import { harnessKey, harnessName } from "../ds/ui/agent-avatar.tsx";
import { activityLine, age } from "../lib/format.ts";
import { navigate } from "../lib/router.ts";
import {
	attention,
	hello,
	nodes,
	recentRead,
	refreshAll,
	treeVersion,
} from "../lib/store.ts";
import { AgentEmblem } from "../mobile/AgentEmblem.tsx";
import { emblemCss, moodOf } from "../mobile/emblem.ts";
import { groupSelector } from "../mobile/projectGroup.ts";
import WallTasks from "../mobile/WallTasks.tsx";
import "../mobile/wall.css";

type WallView = "all" | "projects" | "tasks";

const VIEW_KEY = "pulsar.wallView";
const VIEW_OPTIONS = [
	{ value: "all", label: "All" },
	{ value: "projects", label: "Projects" },
	{ value: "tasks", label: "Tasks" },
] as const;

function readInitialView(): WallView {
	try {
		const v = readStorage(VIEW_KEY);
		if (v === "all" || v === "projects" || v === "tasks") return v;
	} catch {}
	return "all";
}

function mergeAgents(live: AgentRow[], fallback: AgentRow[]): AgentRow[] {
	const byId = new Map<string, AgentRow>();
	for (const a of live) byId.set(a.id, a);
	if (byId.size === 0) {
		for (const a of fallback) byId.set(a.id, a);
		for (const n of nodes.values()) {
			if (n.kind === "agent" && n.agent && !byId.has(n.agent.id))
				byId.set(n.agent.id, n.agent);
		}
	}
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

function DesktopAgentTile({
	a,
	showMachine,
}: {
	a: AgentRow;
	showMachine: boolean;
}) {
	const now = useNow();
	const mood = moodOf(a);
	const need = mood === "waiting";
	const old = mood === "asleep";
	const hue = emblemCss(a.id);
	const hk = harnessKey(a.harness);
	const prog = a.taskProgress;
	const pct =
		prog && prog.total > 0
			? Math.min(100, Math.round((prog.done / prog.total) * 100))
			: null;
	const place = [a.project, showMachine ? a.machine : null]
		.filter(Boolean)
		.join(" @ ");
	const line =
		a.state === "needs-you" && a.needsYou?.detail
			? a.needsYou.detail
			: activityLine(a, false);

	return (
		<button
			type="button"
			className={`cw-tile d-card-row${need ? " is-need" : ""}${old ? " is-old" : ""}`}
			style={{ "--tile-hue": hue } as React.CSSProperties}
			data-agent={a.id}
			data-prefetch-agent={a.id}
			data-testid="wall-tile"
			aria-label={`${a.name}, ${stateWord(a)}${line ? `, ${line}` : ""}`}
			onClick={() => navigate({ view: "agent", id: a.id })}
		>
			<span className="cw-tile-top">
				<AgentEmblem id={a.id} mood={mood} size="md" />
				<span className="cw-tile-meta">
					{need && <span className="cw-dot" aria-hidden="true" />}
					<span>{age(a.lastSeen, now)}</span>
				</span>
			</span>
			<span className="cw-tile-name">{a.name}</span>
			<span className="cw-tile-sub">
				<span className="cw-harness" style={{ color: `var(--ds-h-${hk}-fg)` }}>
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
			<span className="cw-tile-line">{line || "Ready"}</span>
		</button>
	);
}

export default observer(function RecentWork() {
	const [view, setView] = useState<WallView>(readInitialView);
	const rec = useRecentWork(20);
	const q = useAgents({ selector: "*", sort: "attention", limit: 100 });
	const _tv = treeVersion.value;
	const _att = attention.value;

	const changeView = (next: WallView) => {
		setView(next);
		try {
			writeStorage(VIEW_KEY, next);
		} catch {}
	};

	const fallbackAgents = useMemo(
		() => rec.flatMap((it) => ("agent" in it ? [it.agent] : [])),
		[rec],
	);
	const otherItems = useMemo(() => rec.filter((it) => !("agent" in it)), [rec]);
	const allAgents = useMemo(
		() => mergeAgents(q.items, fallbackAgents),
		[q.items, fallbackAgents, _tv, _att],
	);
	const showMachine =
		(hello.value?.machines ?? 1) > 1 ||
		new Set(allAgents.map((a) => a.machineId)).size > 1;

	const buckets = useMemo(() => {
		const needs: AgentRow[] = [];
		const working: AgentRow[] = [];
		const done: AgentRow[] = [];
		const earlier: AgentRow[] = [];
		for (const a of allAgents) {
			if (isEarlier(a)) earlier.push(a);
			else if (a.state === "needs-you") needs.push(a);
			else if (a.state === "busy") working.push(a);
			else done.push(a);
		}
		const sort = (list: AgentRow[]) =>
			[...list].sort((a, b) => b.lastSeen - a.lastSeen);
		return [
			{ key: "needs", title: "Needs you", blue: true, items: sort(needs) },
			{
				key: "working",
				title: "Working now",
				blue: false,
				items: sort(working),
			},
			{ key: "done", title: "Done", blue: false, items: sort(done) },
			{ key: "earlier", title: "Earlier", blue: false, items: sort(earlier) },
		].filter((g) => g.items.length > 0);
	}, [allAgents]);

	const projects = useMemo(() => {
		const byProj = new Map<string, { label: string; items: AgentRow[] }>();
		for (const a of allAgents) {
			const base = a.project?.trim() ?? "";
			let entry = byProj.get(base);
			if (!entry) {
				entry = { label: base, items: [] };
				byProj.set(base, entry);
			}
			entry.items.push(a);
		}
		return [...byProj.values()]
			.map((g) => {
				const open = g.items.filter(
					(a) =>
						!isEarlier(a) && (a.state === "needs-you" || a.state === "busy"),
				).length;
				const needs = g.items.some(
					(a) => !isEarlier(a) && a.state === "needs-you",
				);
				const lastSeen = Math.max(...g.items.map((a) => a.lastSeen));
				return {
					...g,
					open,
					needs,
					lastSeen,
					items: [...g.items].sort((a, b) => {
						const rank = (x: AgentRow) =>
							isEarlier(x)
								? 3
								: x.state === "needs-you"
									? 0
									: x.state === "busy"
										? 1
										: 2;
						return rank(a) - rank(b) || b.lastSeen - a.lastSeen;
					}),
				};
			})
			.sort(
				(a, b) =>
					Number(b.needs) - Number(a.needs) ||
					b.open - a.open ||
					b.lastSeen - a.lastSeen,
			);
	}, [allAgents]);

	const loading =
		(q.isPending || recentRead.value === "pending") && allAgents.length === 0;
	const failed =
		q.isError && recentRead.value === "error" && allAgents.length === 0;

	// Both the All and the Projects view need the rest of the agents.
	const counted = q.hasNextPage ? "loaded" : "in all";
	const more = view !== "tasks" && q.hasNextPage && (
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

	return (
		<section className="d-block" aria-labelledby="home-recent">
			<div className="d-block-head">
				<h2 id="home-recent">Recently active</h2>
			</div>
			<div
				className="cw-seg d-wall-seg"
				role="tablist"
				aria-label="Agent wall views"
			>
				{VIEW_OPTIONS.map((o) => {
					const active = view === o.value;
					return (
						<button
							key={o.value}
							type="button"
							role="tab"
							aria-selected={active}
							className={`cw-seg-tab${active ? " is-active" : ""}`}
							onClick={() => changeView(o.value)}
						>
							{o.label}
						</button>
					);
				})}
			</div>
			{view === "tasks" ? (
				<WallTasks />
			) : loading ? (
				<LoadingRows rows={6} avatar label="Loading recent agents" />
			) : failed ? (
				<ErrorState what="load recent agents" onRetry={() => refreshAll()} />
			) : allAgents.length === 0 && otherItems.length === 0 ? (
				<EmptyState text="No agent was active recently." />
			) : view === "all" ? (
				buckets.map((group) => (
					<div key={group.key} className="cw-group">
						<div className="d-block-head">
							<h2 className={group.blue ? "!text-[var(--cw-blue-text)]" : ""}>
								{group.title}
								{group.blue && (
									<span className="ml-1.5 tabular-nums">
										{group.items.length}
									</span>
								)}
							</h2>
						</div>
						<div className="d-wall-grid">
							{group.items.map((a) => (
								<DesktopAgentTile key={a.id} a={a} showMachine={showMachine} />
							))}
						</div>
					</div>
				))
			) : (
				projects.map((proj) => (
					<div key={proj.label} className="cw-group">
						<div className="d-block-head">
							<h2 className={proj.needs ? "!text-[var(--cw-blue-text)]" : ""}>
								{proj.label || "General"}
							</h2>
							<button
								type="button"
								className="cw-group-count"
								onClick={() =>
									navigate({
										view: "broadcast",
										selector: groupSelector(proj.label, proj.items),
									})
								}
							>
								{proj.open} open, {proj.items.length} {counted}
							</button>
						</div>
						<div className="d-wall-grid">
							{proj.items.map((a) => (
								<DesktopAgentTile key={a.id} a={a} showMachine={showMachine} />
							))}
						</div>
					</div>
				))
			)}
			{more}
			{view !== "tasks" && otherItems.length > 0 && (
				<div className="cw-group mt-6">
					<div className="d-block-head">
						<h2>Groups & hosted tasks</h2>
					</div>
					<ul className="d-card">
						{otherItems.map((item) =>
							"agent" in item ? null : (
								<li key={item.key}>
									<button
										type="button"
										className="d-card-row"
										onClick={() => navigate(item.route)}
									>
										<span
											className="size-8 flex-none grid place-items-center rounded-lg bg-[var(--ds-surface-2)]"
											aria-hidden="true"
										>
											{item.kind === "group" ? (
												<MessagesSquareIcon size={18} />
											) : (
												<CloudIcon size={18} />
											)}
										</span>
										<span className="d-card-text">
											<span className="d-card-title">{item.title}</span>
											<span className="d-card-sub">{item.label}</span>
										</span>
										<span className="d-card-meta">
											{item.kind === "group" ? "Group" : "Hosted task"}
										</span>
										<ChevronRightIcon
											className="d-card-chev"
											aria-hidden="true"
										/>
									</button>
								</li>
							),
						)}
					</ul>
				</div>
			)}
		</section>
	);
});
