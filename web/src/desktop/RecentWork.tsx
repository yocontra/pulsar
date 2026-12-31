import { ChevronRightIcon, CloudIcon, MessagesSquareIcon } from "lucide-react";
import { useMemo } from "react";
import type { AgentRow } from "../api/types.ts";
import { observer } from "../base/signals.ts";
import { useRecentWork } from "../components/recentWork.ts";
import { useNow } from "../data/clock.ts";
import { useAgents } from "../data/hooks.ts";
import { EmptyState, ErrorState, LoadingRows } from "../ds/index.ts";
import { age } from "../lib/format.ts";
import { navigate } from "../lib/router.ts";
import {
	attention,
	hello,
	recentRead,
	refreshAll,
	treeVersion,
} from "../lib/store.ts";
import { emblemCss, moodOf } from "../mobile/emblem.ts";
import { groupSelector } from "../mobile/projectGroup.ts";
import WallTasks from "../mobile/WallTasks.tsx";
import {
	bucketAgents,
	groupByProject,
	mergeAgents,
	TileContent,
	tileLabel,
	useWallView,
	WallMore,
	WallTabs,
} from "../mobile/wall.tsx";
import "../mobile/wall.css";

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
	return (
		<button
			type="button"
			className={`cw-tile d-card-row${need ? " is-need" : ""}${old ? " is-old" : ""}`}
			style={{ "--tile-hue": hue } as React.CSSProperties}
			data-agent={a.id}
			data-prefetch-agent={a.id}
			data-testid="wall-tile"
			aria-label={tileLabel(a)}
			onClick={() => navigate({ view: "agent", id: a.id })}
		>
			<TileContent
				agent={a}
				showMachine={showMachine}
				age={<span>{age(a.lastSeen, now)}</span>}
			/>
		</button>
	);
}

export default observer(function RecentWork() {
	const [view, changeView] = useWallView();
	const rec = useRecentWork(20);
	const q = useAgents({ selector: "*", sort: "attention", limit: 100 });
	const _tv = treeVersion.value;
	const _att = attention.value;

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

	const buckets = useMemo(() => bucketAgents(allAgents), [allAgents]);
	const projects = useMemo(() => groupByProject(allAgents), [allAgents]);

	const loading =
		(q.isPending || recentRead.value === "pending") && allAgents.length === 0;
	const failed =
		q.isError && recentRead.value === "error" && allAgents.length === 0;

	// Both the All and the Projects view need the rest of the agents.
	const counted = q.hasNextPage ? "loaded" : "in all";
	return (
		<section className="d-block" aria-labelledby="home-recent">
			<div className="d-block-head">
				<h2 id="home-recent">Recently active</h2>
			</div>
			<WallTabs
				className="cw-seg d-wall-seg"
				view={view}
				onChange={changeView}
			/>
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
			{view !== "tasks" && q.hasNextPage && <WallMore q={q} />}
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
