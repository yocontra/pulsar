/**
 * The Agents tab shares its search and machine tree with the wide workspace.
 * When the tree moves to the sidebar, Home shows recent sessions in its place.
 */
import {
	BellDotIcon,
	ChevronRightIcon,
	ClockIcon,
	CloudOffIcon,
	MessagesSquareIcon,
	SearchIcon,
	SquarePenIcon,
	XIcon,
} from "lucide-react";
import { lazy, memo, Suspense, useEffect, useState } from "react";
import type { TreeNode } from "../api/types.ts";
import { attentionType } from "../approval/attention.ts";
import {
	mobileRows,
	noMatch,
	OFFLINE,
	type Row,
} from "../components/treeRows.ts";
import { num } from "../lib/format.ts";
import { Slot } from "../lib/registry.tsx";
import { navigate } from "../lib/router.ts";
import { observer, signal } from "../lib/signals.ts";
import { readStorage, writeStorage } from "../lib/storage.ts";
import {
	attention,
	branches,
	can,
	expanded,
	filter,
	hello,
	loadMore,
	nodes,
	noteInteraction,
	resetTree,
	setExpanded,
	streamState,
	toggleExpanded,
	togglePin,
	treeVersion,
} from "../lib/store.ts";
import { canStop, isPinned, messageGroup } from "./nav-actions.ts";

// Menus and the stop flow load on first use.
const actions = () => import("./actions.ts");
const agentMenu = (a: import("../api/types.ts").AgentRow) =>
	void actions().then((m) => m.agentMenu(a));
const groupMenu = (n: TreeNode) => void actions().then((m) => m.groupMenu(n));
const confirmStop = (a: import("../api/types.ts").AgentRow) =>
	void actions().then((m) => m.confirmStop(a));

import "./home.css";
import { IonButton, IonItem } from "./ionic.ts";
import { type LazyIonic, useIonicLazy } from "./lazyIonic.ts";
import { useLongPress } from "./longpress.ts";
import { isMaterial, splitTouch } from "./platform.ts";
import {
	AgentRowView,
	GroupRowView,
	PinRowView,
	RowShell,
	statusText,
} from "./rows.tsx";
import type { SearchInputProps } from "./SearchField.tsx";
import { SkeletonRows } from "./skeletons.tsx";
import { TabShell } from "./ui/PageShell.tsx";

const HOME_TITLE = "Agents";

/* ------------------------------------------------------------ rows */

const inGroup = (r?: Row) => !!r && r.t !== "section";

function sectionLabel(r: Extract<Row, { t: "section" }>) {
	return r.key === "s-all" ? "Machines" : r.label;
}

const SectionRow = memo(function SectionRow({
	r,
	first,
}: {
	r: Extract<Row, { t: "section" }>;
	first: boolean;
}) {
	return (
		<div className={`p-section${first ? " is-first" : ""}`} role="presentation">
			<h2>{sectionLabel(r)}</h2>
		</div>
	);
});

/** Wraps a row's cell in swipe actions once the lazy Ionic chunk is in. */
function Swipe({
	lz,
	start,
	end,
	onFull,
	children,
}: {
	lz: LazyIonic | null;
	start?: { label: string; color: string; run: () => void }[];
	end?: { label: string; color: string; run: () => void }[];
	onFull?: () => void;
	children: React.ReactNode;
}) {
	if (!lz || (!start?.length && !end?.length)) return <>{children}</>;
	const close = (e: React.SyntheticEvent) =>
		void (
			e.currentTarget.closest(
				"ion-item-sliding",
			) as HTMLIonItemSlidingElement | null
		)?.close();
	return (
		<lz.IonItemSliding>
			{children}
			{start?.length ? (
				<lz.IonItemOptions side="start">
					{start.map((o) => (
						<lz.IonItemOption
							key={o.label}
							color={o.color}
							onClick={(e: React.MouseEvent) => {
								close(e);
								o.run();
							}}
						>
							{o.label}
						</lz.IonItemOption>
					))}
				</lz.IonItemOptions>
			) : null}
			{end?.length ? (
				<lz.IonItemOptions side="end" onIonSwipe={() => onFull?.()}>
					{end.map((o, i) => (
						<lz.IonItemOption
							key={o.label}
							color={o.color}
							expandable={!!onFull && i === 0}
							onClick={(e: React.MouseEvent) => {
								close(e);
								o.run();
							}}
						>
							{o.label}
						</lz.IonItemOption>
					))}
				</lz.IonItemOptions>
			) : null}
		</lz.IonItemSliding>
	);
}

function NodeCell({
	needsBadge,
	id,
	depth,
	last,
	lz,
}: {
	id: string;
	needsBadge: number;
	depth: number;
	last: boolean;
	lz: LazyIonic | null;
}) {
	const n = nodes.get(id);
	const lp = useLongPress(() => {
		if (!n) return;
		if (n.agent) void agentMenu(n.agent);
		else void groupMenu(n);
	});
	if (!n) return null;
	const lines = last ? "none" : "inset";
	if (n.kind === "agent" && n.agent) {
		const a = n.agent;
		const pinned = isPinned(n.id);
		return (
			<div className="p-press" {...lp}>
				<Swipe
					lz={lz}
					start={[
						{
							label: pinned ? "Unpin" : "Pin",
							color: "warning",
							run: () => togglePin(n),
						},
					]}
					end={[
						{
							label: "Open",
							color: "primary",
							run: () => navigate({ view: "agent", id: a.id }),
						},
						...(!a.archived && !a.id.includes("/sub:")
							? [
									{
										label: a.softArchived ? "Unarchive" : "Archive",
										color: "medium",
										run: () =>
											void import(
												"../features/control/AgentControlPanels.tsx"
											).then((m) => m.toggleAgentArchive(a)),
									},
								]
							: []),
						...(canStop(a)
							? [
									{
										label: "Stop",
										color: "danger",
										run: () => void confirmStop(a),
									},
								]
							: []),
					]}
					onFull={() => navigate({ view: "agent", id: a.id })}
				>
					<IonItem
						button
						detail={false}
						lines={lines}
						role="treeitem"
						aria-level={depth + 1}
						aria-label={`${a.name}, ${statusText(a)}${a.activity ? `, ${a.activity}` : ""}`}
						data-agent={a.id}
						data-node={n.id}
						onClick={() => navigate({ view: "agent", id: a.id })}
					>
						<AgentRowView a={a} depth={depth} />
					</IonItem>
				</Swipe>
			</div>
		);
	}
	const open = expanded.value.has(n.id);
	return (
		<div className="p-press" {...lp}>
			<Swipe
				lz={lz}
				start={[
					{
						label: isPinned(n.id) ? "Unpin" : "Pin",
						color: "warning",
						run: () => togglePin(n),
					},
				]}
				end={[
					{ label: "Message", color: "primary", run: () => messageGroup(n) },
				]}
				onFull={() => messageGroup(n)}
			>
				<IonItem
					button
					detail={false}
					lines={lines}
					role="treeitem"
					aria-level={depth + 1}
					aria-expanded={open ? "true" : "false"}
					aria-label={groupLabel(n, open, needsBadge)}
					data-node={n.id}
					onClick={() => {
						noteInteraction();
						toggleExpanded(n.id);
					}}
				>
					<GroupRowView needsBadge={needsBadge} n={n} depth={depth} />
				</IonItem>
			</Swipe>
		</div>
	);
}

function groupLabel(n: TreeNode, open: boolean, needs: number) {
	const parts = [n.label, n.kind === "machine" ? "machine" : "project"];
	if (needs) parts.push(`${needs} ${needs === 1 ? "needs" : "need"} you`);
	if (n.reason) parts.push(n.reason);
	parts.push(open ? "expanded" : "collapsed");
	return parts.join(", ");
}

/**
 * Load the next page of machines when its "more" row scrolls near. The row
 * drops this ref while a page loads and takes it again after, so each page
 * gets a fresh observer (the row itself stays mounted).
 */
function autoLoad(el: HTMLDivElement | null) {
	if (!el) return;
	const io = new IntersectionObserver(
		(es) => {
			if (es.some((e) => e.isIntersecting)) {
				io.disconnect();
				void loadMore("");
			}
		},
		{ rootMargin: "600px 0px" },
	);
	io.observe(el);
	return () => io.disconnect();
}

const RowView = memo(
	observer(function RowView({
		row,
		first,
		last,
		lz,
	}: {
		row: Row;
		first: boolean;
		last: boolean;
		lz: LazyIonic | null;
	}) {
		const lines = last ? "none" : "inset";
		switch (row.t) {
			case "section":
				return <SectionRow r={row} first={first} />;
			case "pin": {
				const p = row.pin;
				const n = nodes.get(p.id);
				const agent = n?.agent ?? null;
				return (
					<div className="p-cell">
						<Swipe
							lz={lz}
							end={[
								{
									label: "Unpin",
									color: "warning",
									run: () => n && togglePin(n),
								},
							]}
						>
							<IonItem
								button
								detail={!p.agentId}
								lines={lines}
								data-node={p.id}
								aria-label={`${p.name}, pinned`}
								onClick={() =>
									p.agentId
										? navigate({ view: "agent", id: p.agentId })
										: navigate({ view: "node", id: p.id })
								}
							>
								<PinRowView label={p.name} agent={agent} />
							</IonItem>
						</Swipe>
					</div>
				);
			}
			case "node":
				return (
					<div
						className="p-cell"
						data-tree-node={row.id}
						data-expanded={
							nodes.get(row.id)?.kind === "agent"
								? undefined
								: String(expanded.value.has(row.id))
						}
					>
						<NodeCell
							needsBadge={row.needsBadge}
							id={row.id}
							depth={row.depth}
							last={last}
							lz={lz}
						/>
					</div>
				);
			case "offline":
				return (
					<div className="p-cell" data-expanded={String(row.open)}>
						<IonItem
							button
							detail={false}
							lines={lines}
							aria-expanded={row.open ? "true" : "false"}
							data-node={OFFLINE}
							onClick={() => setExpanded(OFFLINE, !row.open)}
						>
							<RowShell
								kind="group"
								lead={
									<span className="p-icon is-offline" aria-hidden="true">
										<CloudOffIcon />
									</span>
								}
								title={`${row.count} offline machines`}
								trail={
									<span className="p-disclose" aria-hidden="true">
										<svg
											viewBox="0 0 24 24"
											fill="none"
											stroke="currentColor"
											strokeLinecap="round"
											strokeLinejoin="round"
										>
											<path d="m9 18 6-6-6-6" />
										</svg>
									</span>
								}
							/>
						</IonItem>
					</div>
				);
			case "more":
				return (
					<div
						className="p-cell"
						ref={row.branch === "" && !row.loading ? autoLoad : undefined}
					>
						<IonItem
							button
							detail={false}
							lines={lines}
							disabled={row.loading}
							onClick={() => void loadMore(row.branch)}
						>
							<RowShell
								kind="plain"
								depth={row.depth}
								title={
									<span className="p-more">
										{row.loading
											? "Loading…"
											: `Show ${row.remaining > 0 ? `${row.remaining} ` : ""}more`}
									</span>
								}
							/>
						</IonItem>
					</div>
				);
			case "loading":
				return (
					<div className="p-cell">
						<SkeletonRows count={1} depth={row.depth} last={last} />
					</div>
				);
			default:
				return null;
		}
	}),
);

const ArchivedMobileSection = lazy(() =>
	import("../features/control/ArchivedMobileSection.tsx").then((m) => ({
		default: m.ArchivedMobileSection,
	})),
);

/* ------------------------------------------------------------ list */

/** Home's tree leaves needs-you to its summary row (NeedsSummary). */
const treeRows = (rows: Row[]) =>
	rows.filter((r) => r.t !== "attn" && r.key !== "s-needs");

// Scroll after React has committed the selected row, once per Recent tap.
let scrollToRecent: string | undefined;
function revealRow(row: HTMLDivElement | null) {
	if (!row) return;
	scrollToRecent = undefined;
	requestAnimationFrame(() => row.scrollIntoView({ block: "nearest" }));
}

function HomeListImpl({ selectedAgent }: { selectedAgent?: string }) {
	const rows = treeRows(mobileRows.value);
	const lz = useIonicLazy();
	const q = filter.value;
	return (
		<>
			<div className="p-list" role="tree" aria-label="Machines">
				{rows.map((row, i) => {
					const gf = inGroup(row) && !inGroup(rows[i - 1]);
					const gl = inGroup(row) && !inGroup(rows[i + 1]);
					const selected =
						selectedAgent &&
						row.t === "node" &&
						nodes.get(row.id)?.agent?.id === selectedAgent;
					return (
						<div
							key={row.key}
							aria-current={selected ? "page" : undefined}
							ref={
								selected && selectedAgent === scrollToRecent
									? revealRow
									: undefined
							}
							className={`p-vrow is-${row.t}${gf ? " gf" : ""}${gl ? " gl" : ""}`}
						>
							<RowView row={row} first={i === 0} last={gl} lz={lz} />
						</div>
					);
				})}
				{noMatch(rows, q) && (
					<div className="p-empty is-search">
						<p>No machines, projects or agents match “{q}”.</p>
					</div>
				)}
			</div>
			{hello.value && (
				<Suspense fallback={null}>
					<ArchivedMobileSection />
				</Suspense>
			)}
			{!q.trim() && <PoolFooter />}
		</>
	);
}
export const HomeList = observer(HomeListImpl);

/** The list's footer: how big the pool is. */
function PoolFooterImpl() {
	const top = branches.get("");
	const agents = (top?.ids ?? []).reduce(
		(n, id) => n + (nodes.get(id)?.rollup?.agents ?? 0),
		0,
	);
	if (!top?.total) return null;
	const m = top.total;
	const shown = top.ids.length >= m;
	return (
		<p className="p-pool-foot" data-testid="pool-footer">
			{shown && agents
				? `${num(agents)} ${agents === 1 ? "agent" : "agents"} on `
				: ""}
			{num(m)} {m === 1 ? "machine" : "machines"}
		</p>
	);
}
const PoolFooter = observer(PoolFooterImpl);

/* ------------------------------------------------------------ needs */

function ActivitySummaryImpl() {
	const n = attention.value.length;
	// While searching, the list is the results.
	const catchUp = hello.value?.features.includes("catch-up");
	if ((!n && !catchUp) || (!splitTouch.value && filter.value.trim()))
		return null;
	const permissions = attention.value.filter(
		(item) => attentionType(item) === "permission",
	).length;
	return (
		<div className="p-vrow is-summary gf gl">
			<div className="p-cell p-bento-deck">
				{n > 0 && (
					<div className="p-bento-slot" data-testid="needs-summary">
						<button
							type="button"
							className="p-bento-card is-needs"
							aria-label={`${num(n)} ${n === 1 ? "needs" : "need"} you`}
							onClick={() => navigate({ view: "needs" })}
						>
							<span className="p-bento-top">
								<span className="p-icon is-needs" aria-hidden="true">
									<BellDotIcon />
								</span>
								<ChevronRightIcon className="p-bento-chev" aria-hidden="true" />
							</span>
							<span className="p-bento-title">
								<strong>{num(n)}</strong> {n === 1 ? "needs" : "need"} you
							</span>
							<span className="p-bento-sub">
								{permissions
									? `${num(permissions)} ${permissions === 1 ? "permission" : "permissions"}`
									: "Review prompts"}
							</span>
						</button>
					</div>
				)}
				{catchUp && (
					<button
						type="button"
						className="p-bento-card is-catchup"
						aria-label="Catch up"
						onClick={() => navigate({ view: "page", name: "catch-up" })}
					>
						<span className="p-bento-top">
							<span className="p-icon is-catch-up" aria-hidden="true">
								<ClockIcon />
							</span>
							<ChevronRightIcon className="p-bento-chev" aria-hidden="true" />
						</span>
						<span className="p-bento-title">Catch up</span>
						<span className="p-bento-sub">Unread & diffs</span>
					</button>
				)}
			</div>
		</div>
	);
}
const ActivitySummary = observer(ActivitySummaryImpl);

/* ------------------------------------------------------------ page */

type Hint = "install" | null;

/** True in the Home Screen app (iOS 27 reports only navigator.standalone). */
function standalone() {
	return (
		matchMedia("(display-mode: standalone)").matches ||
		(navigator as Navigator & { standalone?: boolean }).standalone === true
	);
}

/**
 * Which tip Home shows: "install" in an iPhone or iPad Safari tab until it
 * is dismissed; none in the Home Screen app.
 */
function pickHint(): Hint {
	try {
		if (!/iPhone|iPad/.test(navigator.userAgent) || standalone()) return null;
		return readStorage("pulsar.installHint") ? null : "install";
	} catch {
		return null;
	}
}

const TIPS = {
	install: {
		key: "pulsar.installHint",
		title: "Add Pulsar to your Home Screen",
		text: "Tap Share, then Add to Home Screen. Pulsar opens full screen and can notify you about approvals.",
	},
} as const;

function InstallHint() {
	const [hint, setHint] = useState(pickHint);
	if (!hint) return null;
	const tip = TIPS[hint];
	return (
		<aside className="p-tip is-card" aria-label="Tip">
			<img src="/icon.svg" alt="" />
			<div>
				<strong>{tip.title}</strong>
				<span>{tip.text}</span>
			</div>
			<button
				type="button"
				aria-label="Dismiss tip"
				onClick={() => {
					writeStorage(tip.key, "1");
					setHint(null);
				}}
			>
				<XIcon size={18} />
			</button>
		</aside>
	);
}

/**
 * Shown only when the live connection isn't normal (signal, not noise).
 * Reads the store's mirror of the stream state, not the data layer's
 * useConnection, so the data chunk stays off the first route.
 */
function useOnline() {
	const [on, setOn] = useState(() => navigator.onLine);
	useEffect(() => {
		const up = () => setOn(navigator.onLine);
		addEventListener("online", up);
		addEventListener("offline", up);
		return () => {
			removeEventListener("online", up);
			removeEventListener("offline", up);
		};
	}, []);
	return on;
}
function ConnectionBannerImpl() {
	const online = useOnline();
	const s = streamState.value;
	const c = !online
		? "offline"
		: s === "retrying" || s === "closed"
			? "reconnecting"
			: "live";
	if (c === "live") return null;
	return (
		<div className="p-banner" role="status">
			<CloudOffIcon />
			<span>
				<strong>{c === "offline" ? "Offline" : "Reconnecting…"}</strong>{" "}
				{c === "offline"
					? "Pulsar updates when your connection is back."
					: "What you see may be a few seconds old."}
			</span>
		</div>
	);
}
const ConnectionBanner = observer(ConnectionBannerImpl);

// Konsta's Searchbar is ~3 KB: it loads after the first paint, over a
// plain input of the same size.
const loadSearch = () => import("./SearchField.tsx");
const KonstaSearch = lazy(loadSearch);

let plainFocus = false;

function PlainSearch({ id, placeholder, value, onText }: SearchInputProps) {
	return (
		<div className="k-searchbar p-search-plain">
			<SearchIcon aria-hidden="true" />
			<input
				id={id}
				type="text"
				name="search"
				placeholder={placeholder}
				value={value}
				onChange={(e) => onText(e.currentTarget.value)}
				onFocus={() => {
					plainFocus = true;
				}}
				onBlur={() => {
					plainFocus = false;
				}}
			/>
		</div>
	);
}

/**
 * What the search field holds, before it becomes the filter (250 ms later).
 * Outside the component: Home can remount the field right after the first
 * paint, and text typed before that was lost.
 */
const searchText = signal(filter.peek());
const setSearchText = (v: string) => {
	searchText.value = v;
};

/**
 * The one search field: filters the tree as you type, and message search
 * (the home.search slot) lists matching messages under it.
 */
function SearchFieldImpl() {
	const text = searchText.value;
	useEffect(() => {
		const t = setTimeout(() => {
			if (text !== filter.peek()) {
				filter.value = text;
				resetTree();
			}
		}, 250);
		return () => clearTimeout(t);
	}, [text]);
	const input = {
		id: "p-home-q",
		placeholder: "Search",
		value: text,
		onText: setSearchText,
		focused: () => plainFocus,
	};
	return (
		<div role="search" className="p-home-search" data-testid="home-search">
			<label htmlFor="p-home-q" className="sr-only">
				Search agents and messages
			</label>
			<Suspense fallback={<PlainSearch {...input} />}>
				<KonstaSearch {...input} />
			</Suspense>
		</div>
	);
}
export const HomeSearch = observer(SearchFieldImpl);

export const HomeMessageResults = observer(function HomeMessageResults() {
	const query = filter.value;
	return query.trim() ? <Slot name="home.search" query={query} /> : null;
});

const RecentSessions = lazy(() => import("./RecentSessions.tsx"));
const ActiveFleetRail = lazy(() =>
	import("./RecentSessions.tsx").then((m) => ({ default: m.ActiveFleetRail })),
);

const CompactHomeList = observer(function CompactHomeList() {
	const top = branches.get("");
	// Branch mutations notify through treeVersion.
	const loading =
		treeVersion.value < 0 ||
		!hello.value ||
		!top ||
		(top.loading && top.ids.length === 0);
	return loading ? <SkeletonRows count={9} section /> : <HomeList />;
});

function HomeImpl() {
	const wide = splitTouch.value;
	return (
		<TabShell
			title={HOME_TITLE}
			className="p-home"
			below={wide ? undefined : <HomeSearch />}
			end={
				<>
					<Slot name="sidebar.header" mobile />
					{can("rooms") && (
						<IonButton
							aria-label="Rooms"
							title="Rooms & Swarm Boards"
							onClick={() => navigate({ view: "page", name: "rooms" })}
						>
							<MessagesSquareIcon aria-hidden="true" />
						</IonButton>
					)}
					<IonButton
						aria-label="Broadcast…"
						title="Broadcast"
						onClick={() => navigate({ view: "broadcast", selector: "*" })}
					>
						<SquarePenIcon />
					</IonButton>
				</>
			}
		>
			<div className="p-home-body" onTouchStart={noteInteraction}>
				<div className="p-home-head">
					<ConnectionBanner />
					<InstallHint />
				</div>
				<ActivitySummary />
				{wide ? (
					<Suspense fallback={null}>
						<RecentSessions
							searchText={searchText}
							onReveal={(id) => {
								scrollToRecent = id;
							}}
						/>
					</Suspense>
				) : (
					<>
						<Suspense fallback={null}>
							<ActiveFleetRail />
						</Suspense>
						<HomeMessageResults />
						<CompactHomeList />
					</>
				)}
			</div>
			{isMaterial && (
				<div slot="fixed" className="p-fab-slot">
					<Slot name="home.fab" />
				</div>
			)}
		</TabShell>
	);
}

export default observer(HomeImpl);
