import { routeTitle } from "../../lib/route-title.ts";
import type { Route } from "../../lib/router.ts";
import { findAgent } from "../../lib/store.ts";

/**
 * The title of a split pane: the name of the page it shows, in the same words
 * as the page itself. Never a route name or an id.
 */
export function paneTitle(pane: { title?: string; route: Route }): string {
	if (pane.title) return pane.title;
	const r = pane.route;
	if (r.view === "changes") return findAgent(r.id)?.name ?? "Changes";
	if (r.view === "ids") return `${r.ids.length} agents`;
	// The page of this route has the heading "Inbox".
	if (r.view === "page" && r.name === "catch-up") return "Inbox";
	return routeTitle(r) || "Pulsar";
}
