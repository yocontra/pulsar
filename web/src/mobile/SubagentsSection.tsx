import { ChevronRightIcon } from "lucide-react";
import { useState } from "react";
import { observer } from "../base/signals.ts";
import { subagentStateText } from "../components/SubagentRows.tsx";
import { useNow } from "../data/clock.ts";
import { useSubagents } from "../data/index.ts";
import { AgentMark } from "../ds/index.ts";
import { agentColor } from "../lib/agent-color.ts";
import { navigate } from "../lib/router.ts";
import {
	orderSubagents,
	showInactive,
	subagentRole,
	subagentsLabel,
	visibleSubagents,
} from "../lib/subagents.ts";
import { IonToolbar } from "../mobile-ui/ionic.ts";

function SubagentsSectionImpl({
	agentId,
	archived,
}: {
	agentId: string;
	archived?: boolean;
}) {
	const [open, setOpen] = useState(false);
	const now = useNow();
	const show = Boolean(archived) || showInactive.value;
	const list = useSubagents(agentId).data;
	const rows = list ? orderSubagents(visibleSubagents(list.items, show)) : [];
	if (list && rows.length === 0) return null;
	const label = list
		? subagentsLabel(
				{
					total: list.items.length,
					running: list.items.filter((s) => s.state === "running").length,
					waiting: list.items.filter((s) => s.needsYou).length,
					done: list.items.filter((s) => s.state === "done").length,
				},
				show,
			)
		: "Subagents";
	return (
		<IonToolbar className="p-subs-bar">
			<section
				className="p-sa"
				aria-label="Subagents"
				data-subs-section={agentId}
			>
				<button
					type="button"
					className="p-sa-row p-sa-toggle"
					aria-expanded={open}
					onClick={() => setOpen(!open)}
				>
					<span className="p-sa-lines">
						<span className="p-sa-name">{label}</span>
					</span>
					<ChevronRightIcon
						aria-hidden="true"
						className={open ? "p-sa-chev is-open" : "p-sa-chev"}
					/>
				</button>
				{open && (
					<div className="p-sa-list">
						{rows.map(({ sub, level }) => (
							<button
								type="button"
								key={sub.id}
								className={`p-sa-row s-${sub.state}`}
								data-level={Math.min(level, 4) || undefined}
								data-subagent={sub.id}
								onClick={() => navigate({ view: "subagent", id: sub.id })}
							>
								<span className="p-sa-lines">
									<span className="p-sa-name">
										<AgentMark color={agentColor(sub)} />
										{sub.name}
									</span>
									<span className="p-sa-line">
										{[subagentStateText(sub, now), subagentRole(sub)]
											.filter(Boolean)
											.join(" · ")}
									</span>
								</span>
								<ChevronRightIcon aria-hidden="true" className="p-sa-chev" />
							</button>
						))}
					</div>
				)}
			</section>
		</IonToolbar>
	);
}

export const SubagentsSection = observer(SubagentsSectionImpl);
