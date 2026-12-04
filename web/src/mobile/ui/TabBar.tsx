/**
 * The phone's tab bar (tabs.ts): a floating glass capsule on iOS, a
 * Material 3 bottom navigation bar on Android (Konsta's Tabbar follows the
 * theme). It shows on a tab's root page only; pushed pages cover it. Its
 * metrics are px (mobile/ui/ui.css), as a native bar's are: they don't
 * grow with the body text.
 */
import { Icon, Tabbar, TabbarLink, ToolbarPane } from "konsta/react";
import {
	ChartColumnIcon,
	InboxIcon,
	LayoutListIcon,
	SettingsIcon,
} from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { lazy } from "../../lib/lazy.tsx";
import { hrefFor, route } from "../../lib/router.ts";
import { observer } from "../../lib/signals.ts";
import { attention, filter } from "../../lib/store.ts";
import { HomeList, HomeMessageResults, HomeSearch } from "../Home.tsx";
import { splitTouch } from "../platform.ts";
import { activeTab, atTabRoot, selectTab, TABS, type TabId } from "../tabs.ts";

const ICONS: Record<TabId, typeof InboxIcon> = {
	agents: LayoutListIcon,
	needs: InboxIcon,
	usage: ChartColumnIcon,
	settings: SettingsIcon,
};

const Requests = lazy<{ selectedAgent?: string }>(() =>
	import("../NeedsPage.tsx").then((m) => ({ default: m.Requests })),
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
				{(tab.id === "usage" || tab.id === "settings") && (
					<Icon aria-hidden="true" />
				)}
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
				<div className="p-workspace-sources">{TABS.slice(0, 2).map(link)}</div>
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
				<div className="p-workspace-tools">{TABS.slice(2).map(link)}</div>
			</nav>
		</aside>
	);
}

const Workspace = observer(WorkspaceImpl);

// AA in both themes: the link tint (lighter than the fill in dark), body
// text when unselected, and the needs badge's own text color.
const LINK = {
	textIos: "text-[var(--ds-text)]",
	textActiveIos: "text-[var(--ds-link)]",
};
const BADGE = {
	bg: "bg-[var(--ds-needs-badge)]",
	text: "text-[var(--ds-on-needs)]",
};

function TabBarImpl() {
	const expanded = splitTouch.value;
	const shown = !expanded && atTabRoot.value;
	const active = activeTab.value;
	const needs = attention.value.length;
	// Konsta places the active tab's highlight after mounting: no slide in.
	const [settled, setSettled] = useState(false);
	useEffect(() => {
		const t = setTimeout(() => setSettled(true), 100);
		return () => clearTimeout(t);
	}, []);
	// Tab roots pad their content for the bar (mobile/ui/ui.css).
	useEffect(() => {
		document.documentElement.classList.toggle("p-tabs", shown);
	}, [shown]);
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
