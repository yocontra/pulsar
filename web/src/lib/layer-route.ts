import { effect, signal } from "../base/signals.ts";
import { navigate, type Route, route } from "./router.ts";

// Desktop only. Settings and Search have a URL but open as a layer over the
// page behind them. The phone renders both as pages and does not use this.

export const isSearchRoute = (r: Route) =>
	r.view === "page" && r.name === "search";

export const isLayerRoute = (r: Route) =>
	r.view === "settings" || isSearchRoute(r);

/** The last route that is a page: what the main pane shows under a layer. */
export const baseRoute = signal<Route>(
	isLayerRoute(route.peek()) ? { view: "home" } : route.peek(),
);

effect(() => {
	const r = route.value;
	if (!isLayerRoute(r)) baseRoute.value = r;
});

/**
 * Opens Settings at `#/settings/<section>`. A new history entry, so browser
 * Back closes it; a section change inside Settings replaces that entry.
 */
export function openSettings(section?: string) {
	navigate(
		{ view: "settings", ...(section ? { section } : {}) },
		{ replace: route.peek().view === "settings", animated: false },
	);
}

/**
 * Closes the layer and puts back the route behind it. Synchronous, because
 * callers navigate right after they close (`onClose(); navigate(…)`).
 */
export function closeLayerRoute() {
	if (isLayerRoute(route.peek())) navigate(baseRoute.peek(), { replace: true });
}
