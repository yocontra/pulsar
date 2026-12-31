import { useMemo, useState } from "react";
import type { AgentRow, TreeNode } from "../api/types.ts";
import { observer, type Signal } from "../base/signals.ts";
import { readStorage, writeStorage } from "../base/storage.ts";
import { useAgents } from "../data/hooks.ts";
import { navigate, route } from "../lib/router.ts";
import {
	attention,
	branches,
	expanded,
	filter,
	hello,
	loadMore,
	nodes,
	type Pin,
	pins,
	recent,
	setExpanded,
	treeVersion,
} from "../lib/store.ts";
import { splitTouch } from "../mobile-ui/platform.ts";
import { AgentTile } from "./AgentTile.tsx";
import { groupSelector } from "./projectGroup.ts";
import WallTasks from "./WallTasks.tsx";

export type WallView = "all" | "projects" | "tasks";

const VIEW_KEY = "pulsar.wallView";
const VIEW_OPTIONS = [
	{ value: "all", label: "All" },
	{ value: "projects", label: "Projects" },
	{ value: "tasks", label: "Tasks" },
] as const;

const NO_PINS: Pin[] = [];

function readInitialView(): WallView {
	try {
		const v = readStorage(VIEW_KEY);
		if (v === "all" || v === "projects" || v === "tasks") return v;
	} catch {}
	return "all";
}

function mergeAgents(live: AgentRow[], fallbackRecent: AgentRow[]): AgentRow[] {
	const byId = new Map<string, AgentRow>();
	for (const a of live) byId.set(a.id, a);
	if (byId.size === 0) {
		for (const a of fallbackRecent) byId.set(a.id, a);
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

function matchesQuery(a: AgentRow, raw: string): boolean {
	const q = raw.trim().toLowerCase();
	if (!q) return true;
	return [
		a.name,
		a.project,
		a.machine,
		a.harness,
		a.activity,
		a.needsYou?.detail,
		a.branch,
	].some((part) => part?.toLowerCase().includes(q));
}

function isEarlier(a: AgentRow): boolean {
	return (
		Boolean(a.archived) ||
		Boolean(a.softArchived) ||
		a.state === "offline" ||
		a.state === "unknown"
	);
}

function sortGroup(list: AgentRow[]): AgentRow[] {
	return [...list].sort((a, b) => b.lastSeen - a.lastSeen);
}

function revealRecent(agent: AgentRow, searchText: Signal<string>) {
	const ancestors: string[] = [];
	const matches = [
		(n: TreeNode) => n.machineId === agent.machineId,
		(n: TreeNode) => n.project === agent.project,
		(n: TreeNode) => n.agent?.id === agent.id,
	];
	let fetchedPage = false;
	function reveal() {
		const current = route.peek();
		if (
			current.view !== "agent" ||
			current.id !== agent.id ||
			!splitTouch.peek() ||
			searchText.peek().trim() ||
			filter.peek().trim() ||
			ancestors.some((id) => !expanded.peek().has(id))
		)
			return stop();
		while (ancestors.length < matches.length) {
			const parent = ancestors.at(-1) ?? "";
			const branch = branches.get(parent);
			if (!branch || branch.loading) return;
			const match = matches[ancestors.length]!;
			const id = branch.ids.find((id) => {
				const node = nodes.get(id);
				return node && match(node);
			});
			if (!id) {
				if (fetchedPage || !branch.nextCursor) return stop();
				fetchedPage = true;
				loadMore(parent);
				return;
			}
			if (ancestors.length === matches.length - 1) return stop();
			ancestors.push(id);
			fetchedPage = false;
			if (!expanded.peek().has(id)) setExpanded(id, true);
		}
	}
	const subscriptions = [route, splitTouch, searchText, treeVersion].map((s) =>
		s.subscribe(reveal),
	);
	const stop = () => subscriptions.forEach((unsubscribe) => unsubscribe());
	reveal();
}

function AgentWallImpl({
	searchText,
	onReveal,
}: {
	searchText?: Signal<string>;
	onReveal?: (id: string) => void;
}) {
	const [view, setView] = useState<WallView>(readInitialView);
	const q = useAgents({ selector: "*", sort: "attention", limit: 100 });
	// Subscribe to treeVersion/attention/recent for instant snapshot rendering.
	const _tv = treeVersion.value;
	const _att = attention.value;
	const _rec = recent.value;
	const query = filter.value;
	// The tree below the wall in the wide sidebar has its own pinned rows.
	const pinned = splitTouch.value ? NO_PINS : pins.value;

	const handleSelect = (a: AgentRow) => {
		const reveal =
			splitTouch.peek() && !searchText?.peek().trim() && !filter.peek().trim();
		if (reveal) onReveal?.(a.id);
		navigate({ view: "agent", id: a.id });
		if (reveal && searchText) revealRecent(a, searchText);
	};

	const changeView = (next: WallView) => {
		setView(next);
		try {
			writeStorage(VIEW_KEY, next);
		} catch {}
	};

	const allAgents = useMemo(
		() => mergeAgents(q.items, _rec),
		[q.items, _rec, _tv, _att],
	);
	const visible = useMemo(
		() => allAgents.filter((a) => matchesQuery(a, query)),
		[allAgents, query],
	);
	const showMachine =
		(hello.value?.machines ?? 1) > 1 ||
		new Set(allAgents.map((a) => a.machineId)).size > 1;

	const buckets = useMemo(() => {
		const pinIds = new Set(pinned.map((p) => p.agentId));
		const needs: AgentRow[] = [];
		const pinnedAgents: AgentRow[] = [];
		const working: AgentRow[] = [];
		const done: AgentRow[] = [];
		const earlier: AgentRow[] = [];
		for (const a of visible) {
			if (!isEarlier(a) && a.state === "needs-you") needs.push(a);
			else if (pinIds.has(a.id)) pinnedAgents.push(a);
			else if (isEarlier(a)) earlier.push(a);
			else if (a.state === "busy") working.push(a);
			else done.push(a);
		}
		return [
			{ key: "needs", title: "Needs you", blue: true, items: sortGroup(needs) },
			{
				key: "pinned",
				title: "Pinned",
				blue: false,
				items: sortGroup(pinnedAgents),
			},
			{
				key: "working",
				title: "Working now",
				blue: false,
				items: sortGroup(working),
			},
			{ key: "done", title: "Done", blue: false, items: sortGroup(done) },
			{
				key: "earlier",
				title: "Earlier",
				blue: false,
				items: sortGroup(earlier),
			},
		].filter((g) => g.items.length > 0);
	}, [visible, pinned]);

	const projects = useMemo(() => {
		const byProj = new Map<
			string,
			{ label: string; machines: Set<string>; items: AgentRow[] }
		>();
		for (const a of visible) {
			const base = a.project?.trim() ?? "";
			let entry = byProj.get(base);
			if (!entry) {
				entry = { label: base, machines: new Set(), items: [] };
				byProj.set(base, entry);
			}
			if (a.machine) entry.machines.add(a.machine);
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
	}, [visible]);

	const loading = q.isPending && allAgents.length === 0;

	// Both the All and the Projects view need the rest of the agents.
	const counted = q.hasNextPage ? "loaded" : "in all";
	const more = view !== "tasks" && visible.length > 0 && q.hasNextPage && (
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
		<div className="cw-wall" data-testid="agent-wall">
			<div className="cw-seg-wrap">
				<div className="cw-seg" role="tablist" aria-label="Agent wall views">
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
			</div>

			{view === "tasks" ? (
				<WallTasks />
			) : loading ? (
				<div className="cw-grid" role="status" aria-label="Loading agents">
					{[0, 1, 2, 3, 4, 5].map((i) => (
						<div key={i} className="cw-tile cw-tile-sk" />
					))}
				</div>
			) : visible.length === 0 ? (
				<div className="p-empty is-search">
					<p>
						{query.trim()
							? `No agents match “${query.trim()}”.`
							: "No agents connected yet."}
					</p>
				</div>
			) : view === "all" ? (
				buckets.map((group) => (
					<section
						key={group.key}
						className="cw-group"
						aria-label={group.title}
					>
						<div className="p-section cw-group-head">
							<h2 className={group.blue ? "is-blue" : undefined}>
								{group.title}
							</h2>
							{group.blue && (
								<span className="cw-group-count is-blue">
									{group.items.length}
								</span>
							)}
						</div>
						<div className="cw-grid">
							{group.items.map((a) => (
								<AgentTile
									key={a.id}
									agent={a}
									showMachine={showMachine}
									onSelect={handleSelect}
								/>
							))}
						</div>
					</section>
				))
			) : (
				projects.map((proj) => (
					<section
						key={proj.label}
						className="cw-group"
						aria-label={proj.label || "General"}
					>
						<div className="p-section cw-group-head">
							<h2 className={proj.needs ? "is-blue" : undefined}>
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
						<div className="cw-grid">
							{proj.items.map((a) => (
								<AgentTile
									key={a.id}
									agent={a}
									showMachine={showMachine}
									onSelect={handleSelect}
								/>
							))}
						</div>
					</section>
				))
			)}
			{more}
		</div>
	);
}

export const AgentWall = observer(AgentWallImpl);
