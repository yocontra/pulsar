import { useMemo } from "react";
import type { AgentRow, TreeNode } from "../api/types.ts";
import { observer, type Signal } from "../base/signals.ts";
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
import {
	bucketAgents,
	groupByProject,
	mergeAgents,
	useWallView,
	WallMore,
	WallTabs,
} from "./wall.tsx";

const NO_PINS: Pin[] = [];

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
	const [view, changeView] = useWallView();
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

	const buckets = useMemo(
		() => bucketAgents(visible, new Set(pinned.map((p) => p.agentId))),
		[visible, pinned],
	);
	const projects = useMemo(() => groupByProject(visible), [visible]);

	const loading = q.isPending && allAgents.length === 0;

	// Both the All and the Projects view need the rest of the agents.
	const counted = q.hasNextPage ? "loaded" : "in all";
	return (
		<div className="cw-wall" data-testid="agent-wall">
			<div className="cw-seg-wrap">
				<WallTabs className="cw-seg" view={view} onChange={changeView} />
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
			{view !== "tasks" && visible.length > 0 && q.hasNextPage && (
				<WallMore q={q} />
			)}
		</div>
	);
}

export const AgentWall = observer(AgentWallImpl);
