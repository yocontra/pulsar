import { sentence } from "./format.ts";
import type { Route } from "./hash.ts";
import { findPluginView } from "./registry.tsx";
import { findAgent } from "./store.ts";

const PAGE_TITLES: Record<string, string> = {
	"broadcast-results": "Message results",
	"catch-up": "Updates",
	diagnostics: "Diagnostics",
	file: "File",
	handoff: "Hand off",
	hosted: "Hosted tasks",
	new: "New agent",
	pr: "Pull request",
	rooms: "Groups",
	search: "Search",
	usage: "Usage",
};

/** The name of the page a route opens, in the words the UI uses. */
export function routeTitle(r: Route): string {
	switch (r.view) {
		case "home":
			return "Agents";
		case "agent":
		case "approval":
			return findAgent(r.id)?.name ?? "Agent";
		case "subagent":
			return "Subagent";
		case "node":
			return "Agents";
		case "needs":
			return "Inbox";
		case "settings":
			return "Settings";
		case "ids":
			return "Selected";
		case "broadcast":
			return "Broadcast";
		case "changes":
			return r.file ? (r.file.split("/").pop() ?? "Diff") : "Changes";
		case "page":
			if (r.name === "rooms" && r.arg) return "Group";
			if (r.name === "flightdeck")
				return r.params?.tab === "schedules" || r.params?.tab === "workflows"
					? "Automations"
					: "Tasks";
			return PAGE_TITLES[r.name] ?? sentence(r.name.replace(/-/g, " "));
		case "plugin":
			return (
				findPluginView(r.pluginId, r.viewId)?.title ??
				sentence(r.viewId.replace(/-/g, " "))
			);
		case "notfound":
			return "Page not found";
	}
}

/** `document.title` for a route: "Inbox · Pulsar"; "Pulsar" on Agents. */
export function documentTitle(r: Route): string {
	const t = routeTitle(r);
	return r.view === "home" || !t ? "Pulsar" : `${t} · Pulsar`;
}
