import { lazy } from "../lib/lazy.tsx";
import { prefetch } from "../lib/prefetch.ts";
import { pageFor, pageProps } from "../lib/registry.tsx";
import type { Route } from "../lib/router.ts";
import Home from "./Home.tsx";
import { loadLazyIonCss, withLazyIonCss } from "./ionCss.ts";
import { PageSkeleton } from "./skeletons.tsx";

const page = <P extends object>(
	load: () => Promise<{ default: React.ComponentType<P> }>,
) => lazy(withLazyIonCss(load));

const Agent = page<{ id: string }>(() => import("./AgentPage.tsx"));
const Needs = page<object>(() => import("./NeedsPage.tsx"));
const Subagent = page<{ id: string }>(() =>
	import("./AgentPage.tsx").then((m) => ({ default: m.SubagentPage })),
);
const Settings = page<object>(() => import("./SettingsPage.tsx"));
const Ids = page<{ ids: string[] }>(() => import("./IdsPage.tsx"));
const Changes = page<{ id: string; file?: string; cursor?: string }>(
	() => import("../changes/ChangesPage.tsx"),
);

export function preloadPage(r: Route): Promise<unknown> {
	switch (r.view) {
		case "agent":
			return Agent.preload();
		case "approval":
			return r.id.includes("/sub:") ? Subagent.preload() : Agent.preload();
		case "subagent":
			return Subagent.preload();
		case "needs":
			return Needs.preload();
		case "settings":
			return Settings.preload();
		case "ids":
			return Ids.preload();
		case "changes":
			return Changes.preload();
		case "page":
			return Promise.all([pageFor(r)?.phone?.preload?.(), loadLazyIonCss()]);
		default:
			return Promise.resolve();
	}
}

export function preloadPages() {
	prefetch([Agent, Needs, Settings, Ids].map((p) => p.preload));
}

const WithLazyIonCss = lazy<{ children: React.ReactNode }>(
	withLazyIonCss(async () => ({
		default: ({ children }: { children: React.ReactNode }) => <>{children}</>,
	})),
	() => <PageSkeleton title="" />,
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
			return <Settings />;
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
				<Home />
			);
		}
		default:
			return <PageSkeleton title="" />;
	}
}
