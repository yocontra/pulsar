import { Icon, Tabbar, TabbarLink, ToolbarPane } from "konsta/react";
import {
	Building2Icon,
	InboxIcon,
	LayoutListIcon,
	PuzzleIcon,
	SettingsIcon,
} from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { observer } from "../base/signals.ts";
import { lazy } from "../lib/lazy.tsx";
import {
	openPluginView,
	pluginViews,
	safePluginFullscreenUrl,
} from "../lib/registry.tsx";
import { hrefFor, route } from "../lib/router.ts";
import { attention, filter } from "../lib/store.ts";
import { splitTouch } from "../mobile-ui/platform.ts";
import {
	activeTab,
	atTabRoot,
	selectTab,
	TABS,
	type TabId,
} from "../mobile-ui/tabs.ts";
import { HomeList, HomeMessageResults, HomeSearch } from "./Home.tsx";

const ICONS: Record<TabId, typeof InboxIcon> = {
	agents: LayoutListIcon,
	needs: InboxIcon,

	settings: SettingsIcon,
};

const Requests = lazy<{ selectedAgent?: string }>(() =>
	import("./NeedsPage.tsx").then((m) => ({ default: m.Requests })),
);

function WorkspaceImpl() {
	const current = route.value;
	const selectedAgent =
		current.view === "approval" ||
		current.view === "agent" ||
		current.view === "subagent"
			? current.id
			: undefined;
	const active =
		current.view === "approval"
			? "needs"
			: selectedAgent
				? "agents"
				: activeTab.value;
	const pending = attention.value.length;
	const showRequests = active === "needs" && !filter.value.trim();
	const aside = useRef<HTMLElement>(null);
	useLayoutEffect(() => {
		const sidebar = aside.current;
		return () => {
			const focused = document.activeElement;
			if (splitTouch.peek() || !sidebar?.contains(focused)) return;
			const tabId = focused?.getAttribute("data-testid");
			const search = focused?.id === "p-home-q";
			requestAnimationFrame(() => {
				const page = document.querySelector("ion-nav > .ion-page:last-child");
				const compactControl = tabId
					? document.querySelector<HTMLAnchorElement>(
							`.p-tabbar:not(.is-hidden) [data-testid="${tabId}"]`,
						)
					: search && page?.querySelector<HTMLInputElement>("#p-home-q");
				if (compactControl)
					return compactControl.focus({ preventScroll: true });
				const heading = page?.querySelector<HTMLElement>("h1");
				if (heading) {
					heading.tabIndex = -1;
					heading.focus({ preventScroll: true });
				}
			});
		};
	}, []);
	const link = (tab: (typeof TABS)[number]) => {
		const Icon = ICONS[tab.id];
		return (
			<a
				key={tab.id}
				href={hrefFor(tab.route)}
				data-testid={`tab-${tab.id}`}
				aria-current={tab.id === active ? "page" : undefined}
				onClick={(e) => {
					e.preventDefault();
					selectTab(tab.id);
				}}
			>
				{tab.id === "settings" && <Icon aria-hidden="true" />}
				<span>{tab.label}</span>
				{tab.id === "needs" && pending > 0 && (
					<span className="p-workspace-count">{pending}</span>
				)}
			</a>
		);
	};
	return (
		<aside ref={aside} className="p-workspace" aria-label="Workspace">
			<nav aria-label="Main navigation">
				<div className="p-workspace-head">
					<div className="p-workspace-sources">
						{TABS.slice(0, 2).map(link)}
					</div>
					<div className="p-workspace-tools">
						{pluginViews.list().map((v) => {
							const ViewIcon =
								v.icon === "building" ? Building2Icon : PuzzleIcon;
							const fullUrl = safePluginFullscreenUrl(v);
							if (fullUrl) {
								return (
									<a
										key={v.id}
										href={fullUrl}
										data-testid={`workspace-plugin-view-${v.pluginId}-${v.viewId}`}
									>
										<ViewIcon aria-hidden="true" />
										<span>{v.title}</span>
									</a>
								);
							}
							return (
								<a
									key={v.id}
									href={hrefFor({
										view: "plugin",
										pluginId: v.pluginId,
										viewId: v.viewId,
									})}
									data-testid={`workspace-plugin-view-${v.pluginId}-${v.viewId}`}
									onClick={(e) => {
										e.preventDefault();
										openPluginView(v);
									}}
								>
									<ViewIcon aria-hidden="true" />
									<span>{v.title}</span>
								</a>
							);
						})}
						{TABS.slice(2).map(link)}
					</div>
				</div>
				<HomeSearch />
				<div
					key={showRequests ? "requests" : "agents"}
					className="p-workspace-list"
				>
					{showRequests ? (
						<section className="p-needs" aria-label="Pending requests">
							{(pending > 0 || current.view !== "needs") && (
								<Requests selectedAgent={selectedAgent} />
							)}
						</section>
					) : (
						<>
							<HomeMessageResults />
							<HomeList selectedAgent={selectedAgent} />
						</>
					)}
				</div>
			</nav>
		</aside>
	);
}

const Workspace = observer(WorkspaceImpl);

const LINK = {
	textIos: "text-[var(--ds-text-2)]",
	textActiveIos: "text-[var(--cw-blue-text,var(--ds-link))]",
};
const BADGE = {
	bg: "bg-[var(--cw-blue,var(--ds-needs-badge))]",
	text: "text-white",
};

function TabBarImpl() {
	const expanded = splitTouch.value;
	const shown = !expanded && atTabRoot.value;
	const active = activeTab.value;
	const needs = attention.value.length;
	const [settled, setSettled] = useState(false);
	useEffect(() => {
		const t = setTimeout(() => setSettled(true), 100);
		return () => clearTimeout(t);
	}, []);
	useEffect(() => {
		document.documentElement.classList.toggle("p-tabs", !expanded);
	}, [expanded]);
	if (expanded) return <Workspace />;
	return (
		<Tabbar
			labels
			icons
			className={`p-tabbar fixed start-0 bottom-0 z-30${shown ? "" : " is-hidden"}${settled ? "" : " is-settling"}`}
			aria-hidden={!shown}
			inert={!shown}
			data-testid="tabbar"
		>
			<ToolbarPane>
				{TABS.map((t) => {
					const I = ICONS[t.id];
					const on = t.id === active;
					const badge = t.id === "needs" && needs > 0 ? needs : undefined;
					return (
						<TabbarLink
							key={t.id}
							active={on}
							colors={LINK}
							linkProps={{
								href: hrefFor(t.route),
								"aria-current": on ? "page" : undefined,
								"aria-label": badge ? `${t.label}, ${badge}` : t.label,
								"data-testid": `tab-${t.id}`,
							}}
							onClick={(e: React.MouseEvent) => {
								e.preventDefault();
								selectTab(t.id);
							}}
							icon={
								<Icon
									ios={<I className="size-[27px]" strokeWidth={1.75} />}
									material={<I className="size-[24px]" />}
									badge={badge}
									badgeColors={BADGE}
								/>
							}
							label={t.label}
						/>
					);
				})}
			</ToolbarPane>
		</Tabbar>
	);
}

export const TabBar = observer(TabBarImpl);
