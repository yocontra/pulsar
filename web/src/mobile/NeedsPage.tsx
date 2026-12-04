/**
 * The Needs You tab: permissions, plans, questions and terminal waits, each group an
 * inset list (Konsta) of the same rows as Home's needs summary. A tap opens
 * the approval or the agent. The tab's badge counts the same items.
 */
import { InboxIcon } from "lucide-react";
import {
	attentionAction,
	attentionTarget,
	groupAttention,
} from "../approval/attention.ts";
import { observer } from "../lib/signals.ts";
import { attention, filter } from "../lib/store.ts";
import { openNeeds } from "./actions.ts";
import { splitTouch } from "./platform.ts";
import { NeedsRowView } from "./rows.tsx";
import { GroupedList, ListItem } from "./ui/GroupedList.tsx";
import { TabShell } from "./ui/PageShell.tsx";

function RequestsImpl({ selectedAgent }: { selectedAgent?: string }) {
	const items = attention.value;
	const groups = groupAttention(items);
	return (
		<>
			{items.length === 0 ? (
				<div className="p-empty" data-testid="needs-empty">
					<InboxIcon aria-hidden="true" />
					<h3>Nothing needs you.</h3>
					<p>Requests from agents show up here.</p>
				</div>
			) : (
				groups.map(({ label, items: group }) => (
					<GroupedList key={label} title={label}>
						{group.map((item) => (
							<ListItem
								key={item.id}
								link
								linkComponent="button"
								className="p-attn"
								contentClassName="p-li-button"
								titleWrapClassName="p-attn-wrap"
								data-agent={attentionTarget(item)}
								linkProps={{
									type: "button",
									"aria-current":
										selectedAgent === attentionTarget(item)
											? "page"
											: undefined,
									onClick: () => openNeeds(item),
									"aria-label": `${attentionAction(item)}, ${item.agent.name}, ${item.title}`,
								}}
								title={<NeedsRowView item={item} />}
							/>
						))}
					</GroupedList>
				))
			)}
		</>
	);
}
export const Requests = observer(RequestsImpl);

const NeedsPage = observer(function NeedsPage() {
	return (
		<TabShell title="Needs You" className="p-needs" testId="needs">
			{splitTouch.value && attention.value.length > 0 ? (
				<div className="p-empty">
					<InboxIcon aria-hidden="true" />
					<h2>
						{filter.value.trim()
							? "Select a search result"
							: "Select a request from the sidebar"}
					</h2>
				</div>
			) : (
				<Requests />
			)}
		</TabShell>
	);
});
export default NeedsPage;
