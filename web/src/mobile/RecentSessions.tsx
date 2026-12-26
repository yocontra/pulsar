import { CloudIcon, MessagesSquareIcon } from "lucide-react";
import type { AgentRow, TreeNode } from "../api/types.ts";
import { observer, type Signal } from "../base/signals.ts";
import { useRecentWork } from "../components/recentWork.ts";
import { ErrorState } from "../ds/index.ts";
import { activityLine } from "../lib/format.ts";
import { navigate, route } from "../lib/router.ts";
import {
	branches,
	expanded,
	filter,
	loadMore,
	nodes,
	recentRead,
	refreshAll,
	setExpanded,
	treeVersion,
} from "../lib/store.ts";
import { AgentRowView, RowShell } from "../mobile-ui/agent-rows.tsx";
import { IonItem } from "../mobile-ui/ionic.ts";
import { splitTouch } from "../mobile-ui/platform.ts";
import { AgentEmblem } from "./AgentEmblem.tsx";
import { emblemCss, moodOf } from "./emblem.ts";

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

export default observer(function RecentSessions({
	searchText,
	onReveal,
}: {
	searchText: Signal<string>;
	onReveal: (id: string) => void;
}) {
	const agents = useRecentWork(6);
	return (
		<section aria-labelledby="p-home-recent">
			<div className="p-section p-recent-heading">
				<h2 id="p-home-recent">Recent sessions</h2>
			</div>
			{recentRead.value === "pending" ? (
				<div
					className="p-list is-static"
					role="status"
					aria-label="Loading sessions"
				>
					{[42, 53, 31, 38, 56, 48].map((w) => (
						<IonItem key={w}>
							<RowShell
								kind="agent"
								title=""
								lead={<span className="p-avatar p-sk" />}
								sk={{ title: w, sub: w + 24 }}
							/>
						</IonItem>
					))}
				</div>
			) : agents.length ? (
				<div className="p-vrow gf gl">
					<div className="p-cell">
						{agents.map((item, i) => {
							if (!("agent" in item))
								return (
									<IonItem
										key={item.key}
										button
										detail={false}
										lines={i === agents.length - 1 ? "none" : "inset"}
										onClick={() => navigate(item.route)}
									>
										<span className="flex items-center gap-3 min-w-0 py-2">
											{item.kind === "group" ? (
												<MessagesSquareIcon size={20} />
											) : (
												<CloudIcon size={20} />
											)}
											<span className="min-w-0">
												<strong className="block truncate">{item.title}</strong>
												<span className="block truncate ds-muted">
													{item.label}
												</span>
											</span>
										</span>
									</IonItem>
								);
							const a = item.agent;
							return (
								<IonItem
									key={a.id}
									button
									detail={false}
									lines={i === agents.length - 1 ? "none" : "inset"}
									data-agent={a.id}
									onClick={() => {
										const reveal =
											!searchText.peek().trim() && !filter.peek().trim();
										if (reveal) onReveal(a.id);
										navigate({ view: "agent", id: a.id });
										if (reveal) revealRecent(a, searchText);
									}}
								>
									<AgentRowView a={a} withPlace />
								</IonItem>
							);
						})}
					</div>
				</div>
			) : recentRead.value === "error" ? (
				<ErrorState what="load sessions" onRetry={refreshAll} inline />
			) : (
				<p className="p-recent-empty">No recent sessions.</p>
			)}
		</section>
	);
});

export const ActiveFleetRail = observer(function ActiveFleetRail() {
	const items = useRecentWork(6);
	if (filter.value.trim()) return null;
	if (recentRead.value === "pending") return <div className="p-rail-wait" />;

	if (!items.length) return null;
	return (
		<section className="p-fleet-deck" aria-label="Recently active">
			<div className="p-section is-first p-deck-head" role="presentation">
				<h2>
					Recently active
					<span className="p-deck-led" aria-hidden="true" />
				</h2>
			</div>
			{/* A deliberate carousel: cards snap, and the last one in view is cut
			    by a fade so the row reads as scrollable. */}
			<div className="p-active-rail" data-hscroll>
				{items.map((item) => {
					if (!("agent" in item))
						return (
							<button
								key={item.key}
								type="button"
								className="p-active-card"
								onClick={() => navigate(item.route)}
							>
								<span className="p-active-top">
									{item.kind === "group" ? (
										<MessagesSquareIcon size={18} />
									) : (
										<CloudIcon size={18} />
									)}
								</span>
								<span className="p-active-name">{item.title}</span>
								<span className="p-active-sub">{item.label}</span>
							</button>
						);
					const a = item.agent;
					return (
						<button
							key={a.id}
							type="button"
							className="p-active-card"
							style={{ "--tile-hue": emblemCss(a.id) } as React.CSSProperties}
							onClick={() => navigate({ view: "agent", id: a.id })}
						>
							<span className="p-active-top">
								<AgentEmblem id={a.id} mood={moodOf(a)} size="sm" />
								<span className="p-active-machine">{a.machine}</span>
							</span>
							<span className="p-active-name">{a.name}</span>
							<span className="p-active-sub">{activityLine(a)}</span>
						</button>
					);
				})}
			</div>
		</section>
	);
});
