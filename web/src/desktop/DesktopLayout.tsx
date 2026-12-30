import {
	HouseIcon,
	InboxIcon,
	PuzzleIcon,
	SearchIcon,
	SettingsIcon,
	SmartphoneIcon,
	XIcon,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import type { TreeNode } from "../api/types.ts";
import { observer } from "../base/signals.ts";
import { Toasts } from "../components/Toasts.tsx";
import { Kbd } from "../ds/ui/kbd.tsx";
import { Btn } from "../ds/ui/kit.tsx";
import { Skeleton } from "../ds/ui/skeleton.tsx";
import { baseRoute, openSettings } from "../lib/layer-route.ts";
import { lazy } from "../lib/lazy.tsx";
import {
	pageFor,
	pageProps,
	pluginViews,
	Slot,
	safePluginFullscreenUrl,
} from "../lib/registry.tsx";
import { hrefFor, navigate, type Route, route } from "../lib/router.ts";
import { sessionless } from "../lib/sessionless.ts";
import { activePaneId, setPaneRoute, splitPanes } from "../lib/splits.ts";
import {
	attention,
	attentionRead,
	filter,
	hello,
	resetTree,
	selection,
	streamState,
} from "../lib/store.ts";
import { ProveNavItem } from "../prove/ProveNav.tsx";
import {
	Builder,
	IdsView,
	NeedsList,
	ScopeView,
	showPalette,
	showQr,
} from "./chrome.tsx";
import { Home } from "./Home.tsx";
import { SideResizer } from "./SideResizer.tsx";
import { SessionSkeleton } from "./skeletons.tsx";
import { Tree } from "./Tree.tsx";
import { DesktopRow } from "./TreeDesktop.tsx";

// A link that leads nowhere is rare: its view is not part of the first download.
const NotFound = lazy<object>(() =>
	import("../ds/ui/states.tsx").then((m) => ({ default: m.NotFound })),
);
const SessionDesktop = lazy<{
	id: string;
	approval?: boolean;
	changes?: { file: string | null; cursor?: string };
}>(() => import("./SessionDesktop.tsx"), SessionSkeleton);

const PromptDialog = lazy<{ id: string }>(
	() =>
		import("./SessionDesktop.tsx").then((m) => ({
			default: m.PromptDialog,
		})),
	() => <Home />,
);

const SubagentDesktop = lazy<{
	id: string;
	changes?: { file: string | null; cursor?: string };
}>(
	() =>
		import("./SessionDesktop.tsx").then((m) => ({
			default: m.SubagentDesktop,
		})),
	SessionSkeleton,
);

const ContextMenu = lazy<{
	menu: { x: number; y: number; node: TreeNode };
	onClose: () => void;
}>(
	() => import("./desktopKeys.tsx").then((m) => ({ default: m.ContextMenu })),
	undefined,
	{ layer: true },
);

const SplitWorkspace = lazy<{ renderPane: (r: Route) => React.ReactNode }>(
	() => import("../features/splits/SplitWorkspace.tsx"),
);

const PluginViewPane = lazy<{ pluginId: string; viewId: string }>(
	() => import("../components/PluginViewPane.tsx"),
);

function MainPaneImpl({ r }: { r: Route }) {
	switch (r.view) {
		case "agent":
			return <SessionDesktop id={r.id} />;
		case "approval":
			return r.id.includes("/sub:") ? (
				<SubagentDesktop id={r.id} />
			) : sessionless(r.id) ? (
				<PromptDialog id={r.id} />
			) : (
				<SessionDesktop id={r.id} approval />
			);
		case "subagent":
			return <SubagentDesktop id={r.id} />;
		case "changes":
			return r.id.includes("/sub:") ? (
				<SubagentDesktop
					id={r.id}
					changes={{ file: r.file ?? null, cursor: r.cursor }}
				/>
			) : (
				<SessionDesktop id={r.id} changes={{ file: r.file ?? null }} />
			);
		case "node":
			return <ScopeView id={r.id} mobile={false} />;
		case "ids":
			return <IdsView ids={r.ids} mobile={false} />;
		case "needs":
			return <NeedsList mobile={false} />;
		case "page": {
			const Page = pageFor(r)?.desktop;
			return Page ? <Page {...pageProps(r)} /> : <NotFound />;
		}
		case "plugin":
			return <PluginViewPane pluginId={r.pluginId} viewId={r.viewId} />;
		case "home":
			return <Home />;
		// Unknown links, and pages that only the phone has.
		default:
			return <NotFound />;
	}
}

function ConnectionImpl() {
	const s = streamState.value;
	const live = s === "open";
	const word =
		s === "open"
			? "Live"
			: s === "connecting"
				? "Connecting…"
				: "Reconnecting…";
	return (
		<span
			className={`d-conn${live ? " live" : ""}`}
			title={live ? "Updates stream in live" : "Updates paused; retrying"}
		>
			<span className="d-conn-dot" aria-hidden="true" />
			{word}
		</span>
	);
}

function FilterBoxImpl() {
	const [text, setText] = useState(filter.value);
	useEffect(() => {
		const t = setTimeout(() => {
			if (text !== filter.value) {
				filter.value = text;
				resetTree();
			}
		}, 200);
		return () => clearTimeout(t);
	}, [text]);
	return (
		<label className="d-filter">
			<SearchIcon aria-hidden="true" />
			<input
				id="filter"
				className="d-input"
				type="search"
				value={text}
				placeholder="Filter machines, projects, agents"
				aria-label="Filter the tree"
				autoComplete="off"
				spellCheck={false}
				onChange={(e) => setText((e.target as HTMLInputElement).value)}
				onKeyDown={(e) => {
					if (e.key === "Escape") {
						setText("");
						(e.target as HTMLInputElement).blur();
					}
				}}
			/>
			{text ? (
				<Btn
					cls="absolute right-1.5 top-1.5 grid place-items-center size-5 border-0 rounded-[5px] bg-transparent text-[var(--d-fg-3)] p-0 [&_svg]:size-3.5 hover:bg-[var(--d-active)] hover:text-[var(--d-fg)]"
					aria-label="Clear filter"
					title="Clear filter"
					onClick={() => setText("")}
				>
					<XIcon />
				</Btn>
			) : (
				<Kbd className="d-filter-kbd" keys={["/"]} />
			)}
		</label>
	);
}

const EARLY_KEYS = 20;

const AGENTS_VIEWS = new Set<Route["view"]>([
	"home",
	"agent",
	"subagent",
	"approval",
	"changes",
	"node",
	"ids",
]);

function DesktopImpl() {
	const r = route.value;
	// Settings and Search open as layers: the page behind them stays.
	const b = baseRoute.value;
	const main: Route = b.view === "broadcast" ? { view: "home" } : b;
	const h = hello.value!;
	const filterRef = useRef<HTMLDivElement>(null);
	const [menu, setMenu] = useState<{
		x: number;
		y: number;
		node: TreeNode;
	} | null>(null);
	useEffect(() => {
		let off: (() => void) | undefined;
		let live = true;
		const early: KeyboardEvent[] = [];
		const hold = (e: KeyboardEvent) => {
			if (early.length < EARLY_KEYS) early.push(e);
		};
		addEventListener("keydown", hold, true);
		void import("./desktopKeys.tsx").then((m) => {
			removeEventListener("keydown", hold, true);
			if (live) off = m.installDesktopKeys(filterRef, early);
		});
		return () => {
			live = false;
			removeEventListener("keydown", hold, true);
			off?.();
		};
	}, []);
	const sel = selection.value;
	const panes = splitPanes.value;
	const inSplit = panes.length > 1;
	const lastRouteHref = useRef(hrefFor(b));
	useEffect(() => {
		const href = hrefFor(b);
		if (href === lastRouteHref.current) return;
		lastRouteHref.current = href;
		if (splitPanes.peek().length > 1 && b.view !== "broadcast") {
			setPaneRoute(activePaneId.peek(), b);
		}
	}, [b]);
	return (
		<div className="d-app">
			<aside className="d-side" aria-label="Pool">
				<header className="d-brand">
					<img src="/icon.svg" alt="" width={22} height={22} />
					<div className="d-brand-text">
						<span className="d-brand-name">Pulsar</span>
						<span className="d-brand-sub">{h.machine}</span>
					</div>
					<Slot name="sidebar.header" mobile={false} />
					<Btn
						cls="ds-btn is-ghost is-sm is-icon"
						aria-label="Open on phone"
						title="Open on phone"
						onClick={() => (showQr.value = true)}
					>
						<SmartphoneIcon />
					</Btn>
				</header>
				<nav className="d-nav" aria-label="Main">
					<Btn
						cls="d-nav-item"
						aria-current={AGENTS_VIEWS.has(main.view) ? "page" : undefined}
						onClick={() => navigate({ view: "home" })}
					>
						<HouseIcon /> Agents
					</Btn>
					<Btn
						cls="d-nav-item"
						aria-current={
							main.view === "needs" ||
							(main.view === "page" && main.name === "catch-up")
								? "page"
								: undefined
						}
						onClick={() => navigate({ view: "needs" })}
					>
						<InboxIcon /> Inbox{" "}
						{attention.value.length > 0 ? (
							<span className="ds-needs-badge ml-auto">
								{attention.value.length}
							</span>
						) : attentionRead.value === "pending" ? (
							<Skeleton
								className="ml-auto w-5 h-4 rounded-full"
								data-testid="inbox-count-loading"
							/>
						) : attentionRead.value === "error" ? (
							<span
								className="ds-count ml-auto"
								title="Couldn't load the Inbox count"
							>
								<span aria-hidden="true">?</span>
								<span className="sr-only">Count not loaded</span>
							</span>
						) : null}
					</Btn>
					<Btn cls="d-nav-item" onClick={() => (showPalette.value = true)}>
						<SearchIcon /> Search <Kbd keys={["mod", "K"]} />
					</Btn>
					{pluginViews.list().map((v) => {
						const fullUrl = safePluginFullscreenUrl(v);
						if (fullUrl) {
							return (
								<a
									key={v.id}
									href={fullUrl}
									className="d-nav-item"
									data-testid={`plugin-view-${v.pluginId}-${v.viewId}`}
								>
									<PuzzleIcon /> {v.title}
									<span
										className="ml-auto text-xs opacity-45"
										aria-hidden="true"
									>
										↗
									</span>
								</a>
							);
						}
						return (
							<Btn
								key={v.id}
								cls="d-nav-item"
								data-testid={`plugin-view-${v.pluginId}-${v.viewId}`}
								aria-current={
									main.view === "plugin" &&
									main.pluginId === v.pluginId &&
									main.viewId === v.viewId
										? "page"
										: undefined
								}
								onClick={() =>
									navigate({
										view: "plugin",
										pluginId: v.pluginId,
										viewId: v.viewId,
									})
								}
							>
								<PuzzleIcon /> {v.title}
							</Btn>
						);
					})}
					<Slot name="sidebar.nav" mobile={false} />
				</nav>
				<div className="d-filter-wrap" ref={filterRef}>
					<FilterBox />
				</div>
				<Tree
					rowView={DesktopRow}
					onContext={(e, node) => setMenu({ x: e.clientX, y: e.clientY, node })}
				/>
				{sel.size > 0 && (
					<div
						className="selection-bar flex items-center gap-1.5 mx-2 mb-2 py-1.5 pr-1.5 pl-3 rounded-[10px] border border-[var(--ds-border-strong)] bg-[var(--d-raised)] shadow-[var(--d-shadow-pop)] flex-none"
						role="region"
						aria-label="Selection"
					>
						<span className="flex-1 min-w-0 truncate text-[13px] font-[550]">
							{sel.size} selected
						</span>
						<Btn
							cls="ds-btn is-sm"
							onClick={() => (selection.value = new Set())}
						>
							Clear
						</Btn>
						<Btn
							cls="ds-btn is-sm is-primary"
							onClick={() => navigate({ view: "ids", ids: [...sel] })}
						>
							Message <Kbd keys={["B"]} />
						</Btn>
					</div>
				)}
				<footer className="d-side-foot">
					<Connection />
					<span className="spacer" />
					<ProveNavItem />
					<Btn
						cls="ds-btn is-ghost is-sm is-icon"
						aria-label="Settings"
						title="Settings"
						onClick={() => openSettings()}
					>
						<SettingsIcon />
					</Btn>
				</footer>
				<SideResizer />
			</aside>
			<main className="d-main">
				{inSplit ? (
					<SplitWorkspace
						renderPane={(pr) => (
							<MainPane r={pr.view === "broadcast" ? { view: "home" } : pr} />
						)}
					/>
				) : (
					<MainPane r={main} />
				)}
			</main>
			{r.view === "broadcast" && (
				<Builder key={r.selector} selector={r.selector} mobile={false} />
			)}
			{menu && <ContextMenu menu={menu} onClose={() => setMenu(null)} />}
			<Toasts mobile={false} />
		</div>
	);
}

const MainPane = observer(MainPaneImpl);
const Connection = observer(ConnectionImpl);
const FilterBox = observer(FilterBoxImpl);
const Desktop = observer(DesktopImpl);
export default Desktop;
