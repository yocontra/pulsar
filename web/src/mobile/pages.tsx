import { lazy, PageWait } from "../lib/lazy.tsx";
import { prefetch } from "../lib/prefetch.ts";
import {
	findPluginView,
	pageFor,
	pageProps,
	pluginsReady,
} from "../lib/registry.tsx";
import type { Route } from "../lib/router.ts";
import { withLazyIonCss } from "../mobile-ui/ionCss.ts";
import { NotFoundPage } from "../mobile-ui/NotFoundPage.tsx";
import { PageShell } from "../mobile-ui/PageShell.tsx";
import { TABS } from "../mobile-ui/tabs.ts";
import Home from "./Home.tsx";

const page = <P extends object>(
	load: () => Promise<{ default: React.ComponentType<P> }>,
	chat = false,
) => lazy(withLazyIonCss(load), chat ? () => <PageWait chat /> : PageWait);

const Agent = page<{ id: string }>(() => import("./AgentPage.tsx"), true);
const Needs = page<object>(() => import("./NeedsPage.tsx"));
const Subagent = page<{ id: string }>(
	() => import("./AgentPage.tsx").then((m) => ({ default: m.SubagentPage })),
	true,
);
const Settings = page<{ section?: string }>(() => import("./SettingsPage.tsx"));
const Ids = page<{ ids: string[] }>(() => import("./IdsPage.tsx"));
const Changes = page<{ id: string; file?: string; cursor?: string }>(
	() => import("../changes/ChangesPage.tsx"),
);
const PluginViewPane = lazy<{ pluginId: string; viewId: string }>(
	() => import("../components/PluginViewPane.tsx"),
);

const pages = {
	agent: Agent,
	subagent: Subagent,
	needs: Needs,
	settings: Settings,
	ids: Ids,
	changes: Changes,
};

export function preloadPage(r: Route) {
	if (r.view === "page")
		return Promise.all([
			pageFor(r)?.phone?.preload?.(),
			WithLazyIonCss.preload(),
		]);
	return pages[r.view as keyof typeof pages]?.preload();
}

export function preloadPages() {
	prefetch([
		Agent.preload,
		Ids.preload,
		...TABS.map(
			({ route }) =>
				async () =>
					preloadPage(route),
		),
	]);
}

const WithLazyIonCss = lazy<{ children: React.ReactNode }>(
	withLazyIonCss(async () => ({
		default: ({ children }: { children: React.ReactNode }) => <>{children}</>,
	})),
	() => <PageWait />,
);

export function PageFor({ route }: { route: Route }) {
	switch (route.view) {
		case "home":
			return <Home />;
		case "agent":
			return <Agent id={route.id} />;
		case "subagent":
			return <Subagent id={route.id} />;
		case "needs":
			return <Needs />;
		case "settings":
			return <Settings section={route.section} />;
		case "ids":
			return <Ids ids={route.ids} />;
		case "changes":
			return <Changes {...route} />;
		case "page": {
			const Page = pageFor(route)?.phone;
			return Page ? (
				<WithLazyIonCss>
					<Page {...pageProps(route)} />
				</WithLazyIonCss>
			) : (
				<NotFoundPage route={route} />
			);
		}
		case "plugin": {
			const view = findPluginView(route.pluginId, route.viewId);
			return (
				<WithLazyIonCss>
					<PageShell
						title={
							view?.title ??
							(pluginsReady.value === "pending" ? "Loading…" : "Extension")
						}
						route={route}
						large={false}
					>
						<PluginViewPane pluginId={route.pluginId} viewId={route.viewId} />
					</PageShell>
				</WithLazyIonCss>
			);
		}
		case "notfound":
			return <NotFoundPage route={route} />;
		default:
			return <PageWait />;
	}
}
