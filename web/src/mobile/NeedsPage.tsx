import {
	ClipboardListIcon,
	InboxIcon,
	MessageCircleQuestionIcon,
	ShieldCheckIcon,
	SquareTerminalIcon,
} from "lucide-react";
import { memo, type ReactNode } from "react";
import type { AttentionItem } from "../api/types.ts";
import {
	attentionAction,
	attentionTarget,
	attentionType,
	groupAttention,
} from "../approval/attention.ts";
import { terminalTitle, terminalWhy } from "../approval/terminal.ts";
import { visible } from "../approval/visible.ts";
import { InboxSections } from "../components/InboxSections.tsx";
import { FilterSkeleton, useRequestFilter } from "../components/ListFilter.tsx";
import { age } from "../lib/format.ts";
import { observer } from "../lib/signals.ts";
import { attention, attentionRead, filter } from "../lib/store.ts";
import { openNeeds } from "./actions.ts";
import { now } from "./clock.ts";
import { splitTouch } from "./platform.ts";
import { Bar, RowShell } from "./rows.tsx";
import { GroupedList, ListItem } from "./ui/GroupedList.tsx";
import { TabShell } from "./ui/PageShell.tsx";

export function requestLine(item: AttentionItem): ReactNode {
	const ap = item.approval;
	if (!ap) return item.title;
	const input = ap.input as Record<string, unknown>;
	const pick =
		(typeof input.command === "string" && input.command) ||
		(typeof input.CommandLine === "string" && input.CommandLine) ||
		(typeof input.file_path === "string" && input.file_path) ||
		(typeof input.Path === "string" && input.Path) ||
		(typeof input.TargetFile === "string" && input.TargetFile) ||
		(typeof input.AbsolutePath === "string" && input.AbsolutePath) ||
		(typeof input.path === "string" && input.path) ||
		(typeof input.url === "string" && input.url) ||
		null;
	if (!pick) return item.title;
	const pieces = visible(pick.length > 160 ? pick.slice(0, 160) : pick);
	return (
		<code>
			{pieces.map((p, i) =>
				p.mark === "ctl" ? (
					<span key={i} className="p-mark">
						{p.text}
					</span>
				) : p.mark === "space" ? (
					" "
				) : p.mark === "tab" || p.mark === "nl" ? (
					<span key={i} className="p-mark">
						{p.text}
					</span>
				) : (
					p.text
				),
			)}
		</code>
	);
}

const NeedsAge = observer(function NeedsAge({
	createdAt,
}: {
	createdAt: number;
}) {
	return <span className="p-quiet">{age(createdAt, now.value)}</span>;
});

export const NeedsRowView = memo(function NeedsRowView({
	item,
}: {
	item: AttentionItem;
}) {
	const type = attentionType(item);
	const permission = type === "permission";
	const terminal = type === "terminal";
	const why = terminal ? terminalWhy(item) : null;
	return (
		<RowShell
			kind="needs"
			lead={
				<span
					className={`p-icon is-needs${permission ? "" : " is-asked"}`}
					aria-hidden="true"
				>
					{permission ? (
						<ShieldCheckIcon />
					) : terminal ? (
						<SquareTerminalIcon />
					) : type === "plan" ? (
						<ClipboardListIcon />
					) : (
						<MessageCircleQuestionIcon />
					)}
				</span>
			}
			title={item.agent.name}
			sub={
				<>
					{!permission && (
						<span className="p-tool">{attentionAction(item)} · </span>
					)}
					{terminal ? (
						`${terminalTitle(item.agent.machine)}${why ? `. ${why}` : ""}`
					) : permission ? (
						<>
							<span className="p-request-meta">
								<span className="p-tool">
									{item.approval?.tool ?? "Permission"}
								</span>{" "}
								· {item.agent.machine}
							</span>
							<span className="p-request-detail">{requestLine(item)}</span>
						</>
					) : (
						item.title
					)}
				</>
			}
			trail={<NeedsAge createdAt={item.createdAt} />}
		/>
	);
});

function RequestsImpl({ selectedAgent }: { selectedAgent?: string }) {
	const items = attention.value;
	const { field, matches } = useRequestFilter(items);
	if (attentionRead.value === "error")
		return (
			<p className="p-empty" role="alert">
				Couldn’t load requests.
			</p>
		);
	if (attentionRead.value === "pending" && !items.length)
		return (
			<>
				<FilterSkeleton />
				<GroupedList
					title={<Bar w={36} />}
					className="p-sk-item"
					role="status"
					label="Loading requests"
				>
					{[38, 54, 43].map((w) => (
						<ListItem
							key={w}
							className="p-attn"
							titleWrapClassName="p-attn-wrap"
							title={
								<RowShell
									kind="needs"
									lead={<span className="p-icon p-sk" />}
									title=""
									sk={{ title: w, sub: w + 24 }}
								/>
							}
						/>
					))}
				</GroupedList>
			</>
		);
	const groups = groupAttention(matches);
	return (
		<>
			{field}
			{items.length > 0 && !matches.length && (
				<p className="ds-muted text-center">No matching requests</p>
			)}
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
									"aria-label": `${attentionAction(item)}, ${item.agent.name}, ${item.title}, ${item.agent.machine}`,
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
		<TabShell title="Inbox" className="p-needs" testId="needs">
			<InboxSections mobile>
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
			</InboxSections>
		</TabShell>
	);
});
export default NeedsPage;
