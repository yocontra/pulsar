import { ChevronRightIcon } from "lucide-react";
import type { AgentRow } from "../../api/types.ts";
import { useNow } from "../../data/clock.ts";
import {
	AgentAvatar,
	AgentStatus,
	EmptyState,
	ErrorState,
	LoadingRows,
} from "../../ds/index.ts";
import { activityLine } from "../../lib/format.ts";
import { navigate } from "../../lib/router.ts";
import { observer } from "../../lib/signals.ts";
import { recentRead, refreshAll } from "../../lib/store.ts";

function AgentCardRow({ a }: { a: AgentRow }) {
	useNow();
	return (
		<li>
			<button
				type="button"
				className="d-card-row"
				data-prefetch-agent={a.id}
				onClick={() => navigate({ view: "agent", id: a.id })}
			>
				<AgentAvatar harness={a.harness} size="list" />
				<span className="d-card-text">
					<span className="d-card-title">{a.name}</span>
					<span className="d-card-sub">{activityLine(a)}</span>
				</span>
				<span className="d-card-meta">{a.machine}</span>
				<AgentStatus
					state={a.state}
					since={a.stateSince}
					needsReason={a.needsYou?.reason}
					lastSession={a.sessionFrom === "folder"}
					variant={a.state === "needs-you" ? "soft" : "plain"}
				/>
				<ChevronRightIcon className="d-card-chev" aria-hidden="true" />
			</button>
		</li>
	);
}

import { CloudIcon, MessagesSquareIcon } from "lucide-react";
import { useRecentWork } from "../recentWork.ts";
export default observer(function RecentWork() {
	const rec = useRecentWork(20);
	return (
		<section className="d-block" aria-labelledby="home-recent">
			<div className="d-block-head">
				<h2 id="home-recent">Recently active</h2>
			</div>
			{recentRead.value === "pending" ? (
				<LoadingRows rows={6} avatar label="Loading recent agents" />
			) : recentRead.value === "error" && !rec.length ? (
				<ErrorState what="load recent agents" onRetry={() => refreshAll()} />
			) : rec.length ? (
				<ul className="d-card">
					{rec.map((item) =>
						"agent" in item ? (
							<AgentCardRow key={item.key} a={item.agent} />
						) : (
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
			) : (
				<EmptyState text="No agent was active recently." />
			)}
		</section>
	);
});
