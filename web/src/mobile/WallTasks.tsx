import { ChevronRightIcon, ListChecksIcon } from "lucide-react";
import { useEffect, useState } from "react";
import { request } from "../api/client.ts";
import type { AgentChecklistSummary, LaneSummary } from "../api/types.ts";
import { observer } from "../base/signals.ts";
import { useAgentTasks } from "../data/hooks.ts";
import { EmptyState, ErrorState } from "../ds/index.ts";
import { harnessKey, harnessName } from "../ds/ui/agent-avatar.tsx";
import { navigate } from "../lib/router.ts";
import { can } from "../lib/store.ts";
import { AgentEmblem } from "./AgentEmblem.tsx";
import { emblemCss, moodOf } from "./emblem.ts";

function TaskCard({
	task,
	expanded,
	onToggle,
}: {
	task: AgentChecklistSummary;
	expanded: boolean;
	onToggle: () => void;
}) {
	const hue = emblemCss(task.agentId);
	const pct =
		task.total > 0
			? Math.min(100, Math.round((task.done / task.total) * 100))
			: 0;
	const hk = harnessKey(task.harness);
	const mood = moodOf({ state: task.state });
	return (
		<article
			className={`cw-task${expanded ? " is-open" : ""}`}
			style={{ "--tile-hue": hue } as React.CSSProperties}
			data-testid="wall-task-card"
		>
			<button
				type="button"
				className="cw-task-head"
				aria-expanded={expanded}
				onClick={onToggle}
			>
				<AgentEmblem id={task.agentId} mood={mood} size="sm" />
				<span className="cw-task-title">
					<strong>{task.agentName}</strong>
					<small>
						<span style={{ color: `var(--ds-h-${hk}-fg)` }}>
							{harnessName(task.harness)}
						</span>
						{task.project ? ` · ${task.project}` : ""}
					</small>
				</span>
				<span className="cw-task-frac">
					{task.done} of {task.total}
				</span>
			</button>
			<span className="cw-prog cw-task-bar" aria-hidden="true">
				<i style={{ width: `${pct}%` }} />
			</span>
			{expanded && (
				<>
					<ul className="cw-task-list">
						{task.items.map((item, idx) => (
							<li
								key={`${idx}:${item.text}`}
								className={
									item.status === "done"
										? "is-did"
										: item.status === "active"
											? "is-now"
											: item.status === "cancelled"
												? "is-skip"
												: ""
								}
							>
								{item.text}
							</li>
						))}
					</ul>
					<button
						type="button"
						className="cw-task-open"
						onClick={() => navigate({ view: "agent", id: task.agentId })}
					>
						Open agent
						<ChevronRightIcon size={16} aria-hidden="true" />
					</button>
				</>
			)}
		</article>
	);
}

function WallTasksImpl() {
	const q = useAgentTasks(true);
	const items = q.data?.items ?? [];
	const [openId, setOpenId] = useState<string | null>();
	const [lanes, setLanes] = useState<LaneSummary[]>([]);

	useEffect(() => {
		if (!can("lanes")) return;
		let alive = true;
		request<{ items: LaneSummary[] }>("/lanes")
			.then((res) => {
				if (alive) setLanes(res.items ?? []);
			})
			.catch(() => {});
		return () => {
			alive = false;
		};
	}, []);

	// The first card opens once; `null` means that the user closed the card.
	useEffect(() => {
		if (openId === undefined && items.length > 0) setOpenId(items[0]!.agentId);
	}, [items, openId]);

	if (q.isPending && !items.length) {
		return (
			<div className="cw-tasks" role="status" aria-label="Loading tasks">
				{[0, 1, 2].map((i) => (
					<div key={i} className="cw-task cw-task-sk" />
				))}
			</div>
		);
	}
	if (q.isError && !items.length) {
		return (
			<ErrorState
				what="load tasks"
				error={q.error}
				onRetry={() => void q.refetch()}
			/>
		);
	}

	return (
		<div className="cw-tasks">
			{items.length > 0 ? (
				items.map((t) => (
					<TaskCard
						key={t.agentId}
						task={t}
						expanded={openId === t.agentId}
						onToggle={() =>
							setOpenId((cur) => (cur === t.agentId ? null : t.agentId))
						}
					/>
				))
			) : (
				<EmptyState
					icon={<ListChecksIcon aria-hidden="true" />}
					text="No active task checklists yet. Checklists appear here as agents plan their work."
				/>
			)}
			{can("lanes") && lanes.length > 0 && (
				<section className="cw-lanes-block" aria-label="Shared task lanes">
					<div className="p-section">
						<h2>Task lanes</h2>
						<button
							type="button"
							onClick={() => navigate({ view: "page", name: "flightdeck" })}
						>
							Manage
						</button>
					</div>
					<div className="cw-lanes-list">
						{lanes.slice(0, 4).map((lane) => {
							const pct =
								lane.counts.total > 0
									? Math.round((lane.counts.done / lane.counts.total) * 100)
									: 0;
							return (
								<button
									key={lane.slug}
									type="button"
									className="cw-lane-row"
									onClick={() =>
										navigate({
											view: "page",
											name: "flightdeck",
											params: { tab: "lanes", slug: lane.slug },
										})
									}
								>
									<span className="cw-lane-top">
										<strong>{lane.title}</strong>
										<span>
											{lane.counts.done}/{lane.counts.total}
										</span>
									</span>
									<span className="cw-prog" aria-hidden="true">
										<i style={{ width: `${pct}%` }} />
									</span>
								</button>
							);
						})}
					</div>
				</section>
			)}
		</div>
	);
}

export default observer(WallTasksImpl);
