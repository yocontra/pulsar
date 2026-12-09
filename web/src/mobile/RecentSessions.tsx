import type { AgentRow, TreeNode } from "../api/types.ts";
import { AgentAvatar } from "../ds/index.ts";
import { activityLine } from "../lib/format.ts";
import { navigate, route } from "../lib/router.ts";
import { observer, type Signal } from "../lib/signals.ts";
import {
	branches,
	expanded,
	filter,
	loadMore,
	nodes,
	recent,
	setExpanded,
	treeVersion,
} from "../lib/store.ts";
import { IonItem } from "./ionic.ts";
import { splitTouch } from "./platform.ts";
import { AgentRowView } from "./rows.tsx";

// The tree is paged. A tap may fetch another page at each level, but must
// not walk the whole pool in search of a session that has moved or ended.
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
	const agents = recent.value.slice(0, 6);
	return (
		<section aria-labelledby="p-home-recent">
			<div className="p-section p-recent-heading">
				<h2 id="p-home-recent">Recent sessions</h2>
			</div>
			{agents.length ? (
				<div className="p-vrow gf gl">
					<div className="p-cell">
						{agents.map((a, i) => (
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
						))}
					</div>
				</div>
			) : (
				<p className="p-recent-empty">No recent sessions.</p>
			)}
		</section>
	);
});

export const ActiveFleetRail = observer(function ActiveFleetRail() {
	if (filter.value.trim()) return null;
	const items = recent.value.slice(0, 6);
	if (!items.length) return null;
	return (
		<section className="p-fleet-deck" aria-label="Active now">
			<div className="p-section is-first p-deck-head" role="presentation">
				<h2>
					<span className="p-deck-led" aria-hidden="true" />
					Active now
				</h2>
			</div>
			<div className="p-active-rail">
				{items.map((a) => (
					<button
						key={a.id}
						type="button"
						className="p-active-card"
						onClick={() => navigate({ view: "agent", id: a.id })}
					>
						<span className="p-active-top">
							<AgentAvatar harness={a.harness} status={a.state} size="sm" />
							<span className="p-active-machine">{a.machine}</span>
						</span>
						<span className="p-active-name">{a.name}</span>
						<span className="p-active-sub">{activityLine(a)}</span>
					</button>
				))}
			</div>
		</section>
	);
});
