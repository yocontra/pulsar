import {
	ChevronRightIcon,
	ClipboardListIcon,
	InboxIcon,
	MessageCircleQuestionIcon,
	ShieldCheckIcon,
	SquareTerminalIcon,
} from "lucide-react";
import { memo, type ReactNode, useEffect, useRef } from "react";
import type { AttentionItem } from "../api/types.ts";
import {
	attentionAction,
	attentionTarget,
	attentionType,
	groupAttention,
} from "../approval/attention.ts";
import { terminalTitle, terminalWhy } from "../approval/terminal.ts";
import { useRequestFilter } from "../approval/useRequestFilter.ts";
import { visible } from "../approval/visible.ts";
import { InboxSections } from "../components/InboxSections.tsx";
import { FilterSkeleton } from "../components/ListFilter.tsx";
import { EmptyState, ErrorState } from "../ds/index.ts";
import { age } from "../lib/format.ts";
import { observer } from "../lib/signals.ts";
import {
	attention,
	attentionRead,
	filter,
	offlineView,
	refreshAll,
	retry,
} from "../lib/store.ts";
import { Avatar, Bar, RowShell } from "../mobile-ui/agent-rows.tsx";
import { now } from "../mobile-ui/clock.ts";
import { GroupedList, ListItem } from "../mobile-ui/GroupedList.tsx";
import { IonItem } from "../mobile-ui/ionic.ts";
import { type LazyIonic, useIonicLazy } from "../mobile-ui/lazyIonic.ts";
import { TabShell } from "../mobile-ui/PageShell.tsx";
import { splitTouch } from "../mobile-ui/platform.ts";
import { useLongPress } from "./longpress.ts";
import { openNeeds } from "./nav-actions.ts";
import {
	canQuickDecide,
	quickDecide,
	requestMenu,
	requestText,
} from "./needs-quick.ts";
import { Refresher, Swipe } from "./Swipe.tsx";

export function requestLine(item: AttentionItem): ReactNode {
	const pick = item.approval ? requestText(item) : null;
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

const TYPE_ICON = {
	permission: ShieldCheckIcon,
	terminal: SquareTerminalIcon,
	plan: ClipboardListIcon,
	question: MessageCircleQuestionIcon,
} as const;

export const NeedsRowView = memo(function NeedsRowView({
	item,
}: {
	item: AttentionItem;
}) {
	const type = attentionType(item);
	const permission = type === "permission";
	const terminal = type === "terminal";
	const why = terminal ? terminalWhy(item) : null;
	const Icon = TYPE_ICON[type];
	return (
		<RowShell
			kind="needs"
			lead={
				<span className="p-req-lead" aria-hidden="true">
					<Avatar harness={item.agent.harness} />
					<span className={`p-req-badge is-${type}`}>
						<Icon />
					</span>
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
			trail={
				<>
					<NeedsAge createdAt={item.createdAt} />
					<span className="p-disclose" aria-hidden="true">
						<ChevronRightIcon />
					</span>
				</>
			}
		/>
	);
});

/** `aria-current` for the open request. The control that a screen reader
 * lands on is the button inside ion-item, and Ionic copies only the label to
 * it, so this sets the state there. */
function useCurrentItem(selected: boolean) {
	const ref = useRef<HTMLIonItemElement>(null);
	useEffect(() => {
		const el = ref.current;
		if (!el) return;
		let live = true;
		let watch: MutationObserver | undefined;
		const apply = () => {
			const native = el.shadowRoot?.querySelector(".item-native");
			if (selected) native?.setAttribute("aria-current", "page");
			else native?.removeAttribute("aria-current");
		};
		void Promise.resolve(el.componentOnReady?.()).then(() => {
			if (!live || !el.shadowRoot) return;
			apply();
			// Ionic can replace the inner control when it renders again.
			watch = new MutationObserver(apply);
			watch.observe(el.shadowRoot, { childList: true });
		});
		return () => {
			live = false;
			watch?.disconnect();
		};
	}, [selected]);
	return ref;
}

const RequestRow = memo(function RequestRow({
	item,
	selected,
	last,
	lz,
}: {
	item: AttentionItem;
	selected: boolean;
	last: boolean;
	lz: LazyIonic | null;
}) {
	const quick = canQuickDecide(item);
	const lp = useLongPress(() => void requestMenu(item));
	const ionItem = useCurrentItem(selected);
	return (
		<li className="p-attn p-cell" data-agent={attentionTarget(item)}>
			<div className="p-press" {...lp}>
				{/* No full swipe: an answer always takes a tap on its button. */}
				<Swipe
					lz={lz}
					start={
						quick
							? [
									{
										label: "Allow once",
										color: "primary",
										run: () => void quickDecide(item, "allow-once"),
									},
								]
							: undefined
					}
					end={
						quick
							? [
									{
										label: "Deny",
										color: "danger",
										run: () => void quickDecide(item, "deny"),
									},
								]
							: undefined
					}
				>
					<IonItem
						ref={ionItem}
						button
						detail={false}
						lines={last ? "none" : "inset"}
						aria-current={selected ? "page" : undefined}
						aria-label={`${attentionAction(item)}, ${item.agent.name}, ${item.title}, ${item.agent.machine}`}
						onClick={() => openNeeds(item)}
					>
						<NeedsRowView item={item} />
					</IonItem>
				</Swipe>
			</div>
		</li>
	);
});

function RequestsImpl({ selectedAgent }: { selectedAgent?: string }) {
	const items = attention.value;
	const { field, matches } = useRequestFilter(items);
	const lz = useIonicLazy();
	if (attentionRead.value === "error")
		return <ErrorState what="load requests" onRetry={refreshAll} />;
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
				<EmptyState text="No request matches the filter." />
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
						{group.map((item, i) => (
							<RequestRow
								key={item.id}
								item={item}
								selected={selectedAgent === attentionTarget(item)}
								last={i === group.length - 1}
								lz={lz}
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
	const lz = useIonicLazy();
	return (
		<TabShell title="Inbox" className="p-needs" testId="needs">
			<Refresher
				lz={lz}
				onRefresh={() => (offlineView() ? retry() : refreshAll())}
			/>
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
