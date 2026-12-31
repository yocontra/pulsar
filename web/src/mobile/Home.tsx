import {
	Building2Icon,
	ChevronRightIcon,
	CloudOffIcon,
	PuzzleIcon,
	SearchIcon,
	XIcon,
} from "lucide-react";
import { lazy, memo, Suspense, useEffect, useState } from "react";
import type { AgentRow, TreeNode } from "../api/types.ts";
import { observer, signal } from "../base/signals.ts";
import { readStorage, writeStorage } from "../base/storage.ts";
import { AgentScopes } from "../components/AgentScopes.tsx";
import { Btn } from "../ds/ui/kit.tsx";
import {
	openPluginView,
	pluginViews,
	Slot,
	safePluginFullscreenUrl,
} from "../lib/registry.tsx";
import { navigate } from "../lib/router.ts";
import {
	expanded,
	filter,
	hello,
	loadMore,
	nodes,
	noteInteraction,
	offlineView,
	refreshAll,
	retry,
	setExpanded,
	streamState,
	toggleExpanded,
	togglePin,
} from "../lib/store.ts";
import { mobileRows, noMatch, OFFLINE, type Row } from "../shell/treeRows.ts";
import { canStop, isPinned, messageGroup, unpin } from "./nav-actions.ts";

const actions = () => import("./actions.ts");
const agentMenu = (a: AgentRow) => void actions().then((m) => m.agentMenu(a));
const groupMenu = (n: TreeNode) => void actions().then((m) => m.groupMenu(n));
const confirmStop = (a: AgentRow) =>
	void actions().then((m) => m.confirmStop(a));

import "./home.css";
import {
	AgentRowView,
	GroupRowView,
	PinRowView,
	RowShell,
	statusText,
} from "../mobile-ui/agent-rows.tsx";
import { IonItem } from "../mobile-ui/ionic.ts";
import { type LazyIonic, useIonicLazy } from "../mobile-ui/lazyIonic.ts";
import { TabShell } from "../mobile-ui/PageShell.tsx";
import { isMaterial, splitTouch } from "../mobile-ui/platform.ts";
import { useLongPress } from "./longpress.ts";
import "./wall.css";

const AgentWall = lazy(() =>
	import("./AgentWall.tsx").then((m) => ({ default: m.AgentWall })),
);

import type { SearchInputProps } from "./SearchField.tsx";
import { Refresher, Swipe } from "./Swipe.tsx";
import { SkeletonRows } from "./skeletons.tsx";

const HOME_TITLE = "Agents";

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
									run: () => unpin(p.id),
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
										<ChevronRightIcon />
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

const HomeFooter = lazy(() => import("./HomeFooter.tsx"));

const treeRows = (rows: Row[]) =>
	rows.filter((r) => r.t !== "attn" && r.key !== "s-needs");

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
					<HomeFooter />
				</Suspense>
			)}
		</>
	);
}
export const HomeList = observer(HomeListImpl);

type Hint = "install" | null;

function standalone() {
	return (
		matchMedia("(display-mode: standalone)").matches ||
		(navigator as Navigator & { standalone?: boolean }).standalone === true
	);
}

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
		text: "Tap Share → Add to Home Screen for full-screen access and approval alerts.",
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
			<Btn
				cls=""
				aria-label="Dismiss tip"
				onClick={() => {
					writeStorage(tip.key, "1");
					setHint(null);
				}}
			>
				<XIcon size={18} />
			</Btn>
		</aside>
	);
}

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
	// The app's one offline strip (App.tsx) covers the saved-data view.
	if (offlineView()) return null;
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
					: "Updates are paused."}
			</span>
		</div>
	);
}
const ConnectionBanner = observer(ConnectionBannerImpl);

const loadSearch = () => import("./SearchField.tsx");
const KonstaSearch = lazy(loadSearch);

let plainFocus = false;

function PlainSearch({
	id,
	placeholder,
	value,
	onText,
	onKeyDown,
}: SearchInputProps) {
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
				onKeyDown={onKeyDown}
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

const searchText = signal(filter.peek());
const setSearchText = (v: string) => {
	searchText.value = v;
};

function SearchFieldImpl() {
	const text = searchText.value;
	const input = {
		id: "p-home-q",
		placeholder: "Search",
		value: text,
		onText: setSearchText,
		focused: () => plainFocus,
		// Also for the plain field: a key can come before the full one loads.
		onKeyDown: (e: React.KeyboardEvent<HTMLInputElement>) => {
			if (e.nativeEvent.isComposing) return;
			if (e.key === "Escape" && text) {
				e.preventDefault();
				e.stopPropagation();
				setSearchText("");
			}
			if (e.key === "Enter") e.currentTarget.blur();
		},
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

const Outbox = lazy(() =>
	import("../features/queue/Outbox.tsx").then((m) => ({ default: m.Outbox })),
);
function HomeImpl() {
	const wide = splitTouch.value;
	const lz = useIonicLazy();
	const stale = offlineView();
	const views = pluginViews.list();
	const [searchOpen, setSearchOpen] = useState(
		() => filter.peek().trim().length > 0,
	);
	const showSearch = searchOpen || filter.value.trim().length > 0;
	return (
		<TabShell
			title={HOME_TITLE}
			className="p-home"
			below={
				<div className="p-home-wall-bar">
					<span className="p-home-wall-title" aria-hidden="true">
						{HOME_TITLE}
					</span>
					{(!wide || views.length > 0) && (
						<span className="p-home-wall-actions">
							{views.map((v) => {
								const ViewIcon =
									v.icon === "building" ? Building2Icon : PuzzleIcon;
								const fullUrl = safePluginFullscreenUrl(v);
								if (fullUrl) {
									return (
										<a
											key={v.id}
											href={fullUrl}
											className="p-home-plugin-btn"
											data-testid={`mobile-plugin-view-${v.pluginId}-${v.viewId}`}
										>
											<ViewIcon aria-hidden="true" />
											<span>{v.title}</span>
										</a>
									);
								}
								return (
									<button
										key={v.id}
										type="button"
										className="p-home-plugin-btn"
										data-testid={`mobile-plugin-view-${v.pluginId}-${v.viewId}`}
										onClick={() => openPluginView(v)}
									>
										<ViewIcon aria-hidden="true" />
										<span>{v.title}</span>
									</button>
								);
							})}
							{!wide && (
								<button
									type="button"
									className="p-home-search-btn"
									aria-label={showSearch ? "Hide search" : "Search agents"}
									aria-expanded={showSearch}
									onClick={() => {
										if (showSearch) {
											setSearchText("");
											filter.value = "";
											setSearchOpen(false);
										} else {
											setSearchOpen(true);
										}
									}}
								>
									{showSearch ? (
										<XIcon aria-hidden="true" />
									) : (
										<SearchIcon aria-hidden="true" />
									)}
								</button>
							)}
						</span>
					)}
				</div>
			}
			end={<Slot name="sidebar.header" mobile />}
		>
			<Refresher lz={lz} onRefresh={() => (stale ? retry() : refreshAll())} />
			<div
				className={`p-home-body${stale ? " is-stale" : ""}`}
				onTouchStart={noteInteraction}
			>
				{!wide && showSearch && (
					<div className="p-home-search-inline">
						<HomeSearch />
					</div>
				)}
				<div className="p-home-head">
					<ConnectionBanner />
					<Suspense fallback={null}>
						<Outbox />
					</Suspense>
					<InstallHint />
				</div>
				{!filter.value.trim() && (
					<div className="p-home-scopes">
						<AgentScopes />
					</div>
				)}
				<Suspense
					fallback={
						<div className="cw-wall">
							<div
								className="cw-grid"
								role="status"
								aria-label="Loading agents"
							>
								{[0, 1, 2, 3].map((i) => (
									<div key={i} className="cw-tile cw-tile-sk" />
								))}
							</div>
						</div>
					}
				>
					<AgentWall
						searchText={wide ? searchText : undefined}
						onReveal={
							wide
								? (id) => {
										scrollToRecent = id;
									}
								: undefined
						}
					/>
				</Suspense>
				{!wide && <HomeMessageResults />}
				<Suspense fallback={null}>
					<HomeFooter />
				</Suspense>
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
