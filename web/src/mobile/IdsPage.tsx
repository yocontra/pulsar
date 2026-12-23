import { Composer } from "../components/Composer.tsx";
import { GroupSelection } from "../components/GroupSelection.tsx";
import { useAgents } from "../components/ScopeView.tsx";
import { num, plural } from "../lib/format.ts";
import { navigate } from "../lib/router.ts";
import "./agent.css";
import { AgentRowView, RowShell } from "../mobile-ui/agent-rows.tsx";
import { GroupedList, ListItem } from "../mobile-ui/GroupedList.tsx";
import { PageShell } from "../mobile-ui/PageShell.tsx";

const SHOWN = 12;

export default function IdsPage({ ids }: { ids: string[] }) {
	const page = useAgents({ ids }, SHOWN);
	const label = plural(ids.length, "selected agent");
	const more = ids.length - (page?.items.length ?? 0);
	return (
		<PageShell
			title={ids.length === 1 ? "1 Agent" : `${num(ids.length)} Agents`}
			route={{ view: "ids", ids }}
			large={false}
			className="p-ids"
			testId="ids-page"
			end={
				<GroupSelection
					key={JSON.stringify(ids)}
					agents={page?.items}
					ids={ids}
					mobile
				/>
			}
			footer={
				<div className="p-ids-dock">
					<Composer
						key={ids.join(",")}
						target={{ kind: "ids", ids, label }}
						compact
						autofocus={false}
					/>
				</div>
			}
		>
			<GroupedList
				title="Each agent gets its own copy"
				label="Agents"
				footer={
					<span data-testid="ids-footer">
						{plural(ids.length, "agent")}
						{page && more > 0 ? ` · ${num(more)} more not shown` : ""}
					</span>
				}
			>
				{page
					? page.items.map((a) => (
							<ListItem
								key={a.id}
								className="p-ids-row"
								link
								linkComponent="button"
								title={<AgentRowView a={a} withPlace />}
								onClick={() => navigate({ view: "agent", id: a.id })}
							/>
						))
					: Array.from({ length: Math.min(ids.length, SHOWN) }, (_, i) => (
							<ListItem
								key={i}
								className="p-ids-row"
								title={
									<RowShell
										kind="agent"
										title=""
										lead={<span className="p-avatar p-sk" />}
										sk={{ title: 40, sub: 68 }}
									/>
								}
							/>
						))}
			</GroupedList>
		</PageShell>
	);
}
