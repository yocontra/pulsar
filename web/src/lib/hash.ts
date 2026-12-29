export type Route =
	| { view: "home" }
	| { view: "agent"; id: string; event?: string }
	| { view: "subagent"; id: string; event?: string }
	| { view: "node"; id: string }
	| { view: "ids"; ids: string[] }
	| { view: "broadcast"; selector: string }
	| { view: "needs"; section?: "updates" }
	| { view: "approval"; id: string }
	| {
			view: "changes";
			id: string;
			file?: string;
			mode?: "base" | "worktree";
			cursor?: string;
	  }
	| { view: "settings"; section?: string }
	| {
			view: "page";
			name: string;
			arg?: string;
			params?: Record<string, string>;
	  }
	| { view: "plugin"; pluginId: string; viewId: string }
	// A link that names no page. `path` is the hash after "#/", kept as typed.
	| { view: "notfound"; path: string };

const BUILT_IN = new Set([
	"a",
	"s",
	"n",
	"ids",
	"broadcast",
	"needs",
	"approval",
	"changes",
	"settings",
	"ask",
	"p",
]);
const pageNames = new Set<string>();
const pageListeners = new Set<() => void>();

export function registerPageName(name: string) {
	if (!/^[a-z][a-z0-9-]{0,31}$/.test(name) || BUILT_IN.has(name))
		throw new Error(`not a page name: ${name}`);
	pageNames.add(name);
	for (const fn of pageListeners) fn();
}

export function unregisterPageName(name: string) {
	pageNames.delete(name);
}

export function onPageName(fn: () => void): () => void {
	pageListeners.add(fn);
	return () => {
		pageListeners.delete(fn);
	};
}

export function parseHash(hash: string): Route {
	const h = hash.replace(/^#/, "");
	const [path = "", qs = ""] = h.split("?");
	const params = new URLSearchParams(qs);
	const parts = path.split("/").filter(Boolean);
	let arg = "";
	try {
		arg = parts[1] ? decodeURIComponent(parts.slice(1).join("/")) : "";
	} catch {
		return { view: "home" };
	}
	switch (parts[0]) {
		case "a":
		case "s": {
			if (!arg) return { view: "home" };
			const event = params.get("event") ?? params.get("e");
			return {
				view: parts[0] === "s" || arg.includes("/sub:") ? "subagent" : "agent",
				id: arg,
				...(event ? { event } : {}),
			};
		}
		case "n":
			return arg ? { view: "node", id: arg } : { view: "home" };
		case "ids":
			return {
				view: "ids",
				ids: (params.get("ids") ?? "").split(",").filter(Boolean),
			};
		case "broadcast":
			return { view: "broadcast", selector: params.get("s") ?? "*" };
		case "needs":
			// `#/needs/updates` opens the Updates section. The address stays
			// `#/needs`: the section is not a page of its own.
			return arg === "updates"
				? { view: "needs", section: "updates" }
				: { view: "needs" };
		case "approval":
			return arg ? { view: "approval", id: arg } : { view: "home" };
		case "changes": {
			const file = params.get("f");
			const mode = params.get("mode");
			const cursor = arg.includes("/sub:") && params.get("cursor");
			return arg
				? {
						view: "changes",
						id: arg,
						...(file ? { file } : {}),
						...(mode === "base" || mode === "worktree" ? { mode } : {}),
						...(cursor ? { cursor } : {}),
					}
				: { view: "home" };
		}
		case "settings":
			return arg ? { view: "settings", section: arg } : { view: "settings" };
		case "ask": {
			// Ask is retired. Its links open Search, with the question if any.
			const q = params.get("q");
			return { view: "page", name: "search", ...(q ? { params: { q } } : {}) };
		}
		case "p": {
			const pluginId = parts[1];
			const viewId = parts[2];
			if (
				pluginId &&
				viewId &&
				/^[a-z][a-z0-9-]{0,63}$/.test(pluginId) &&
				/^[a-zA-Z0-9._-]{1,64}$/.test(viewId)
			) {
				return { view: "plugin", pluginId, viewId };
			}
			return { view: "notfound", path: h.replace(/^\/+/, "") };
		}
		default: {
			const name = parts[0] ?? "";
			if (!name) return { view: "home" };
			if (!pageNames.has(name))
				return { view: "notfound", path: h.replace(/^\/+/, "") };
			const p = Object.fromEntries(params);
			return {
				view: "page",
				name,
				...(arg ? { arg } : {}),
				...(Object.keys(p).length ? { params: p } : {}),
			};
		}
	}
}

export function hrefFor(r: Route): string {
	const e = encodeURIComponent;
	switch (r.view) {
		case "home":
			return "#/";
		case "agent":
		case "subagent": {
			const kind = r.view === "subagent" || r.id.includes("/sub:") ? "s" : "a";
			return `#/${kind}/${e(r.id)}${r.event ? `?event=${e(r.event)}` : ""}`;
		}
		case "node":
			return `#/n/${e(r.id)}`;
		case "ids":
			return `#/ids?ids=${r.ids.map(e).join(",")}`;
		case "broadcast":
			return `#/broadcast?s=${e(r.selector)}`;
		case "needs":
			return "#/needs";
		case "approval":
			return `#/approval/${e(r.id)}`;
		case "changes": {
			const query = [
				r.file && `f=${e(r.file)}`,
				r.mode && `mode=${r.mode}`,
				r.cursor && `cursor=${e(r.cursor)}`,
			]
				.filter(Boolean)
				.join("&");
			return `#/changes/${e(r.id)}${query ? `?${query}` : ""}`;
		}
		case "settings":
			return r.section ? `#/settings/${e(r.section)}` : "#/settings";
		case "page": {
			const qs = new URLSearchParams(r.params ?? {}).toString();
			return `#/${e(r.name)}${r.arg ? `/${e(r.arg)}` : ""}${qs ? `?${qs}` : ""}`;
		}
		case "plugin":
			return `#/p/${e(r.pluginId)}/${e(r.viewId)}`;
		case "notfound":
			return `#/${r.path}`;
	}
}

export function turnLink(id: string, event: string): string {
	return new URL(hrefFor({ view: "agent", id, event }), location.href).href;
}
