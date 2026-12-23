import { hrefFor, type Route } from "../lib/router.ts";
import { sessionless } from "../lib/sessionless.ts";
import { tabStart } from "./tabs.ts";

function pageOf(r: Route): Route | null {
	if (r.view === "approval")
		return sessionless(r.id)
			? null
			: {
					view: r.id.includes("/sub:") ? "subagent" : "agent",
					id: r.id,
				};
	if (r.view === "node" || r.view === "broadcast") return null;
	if ((r.view === "agent" || r.view === "subagent") && r.event)
		return { view: r.view, id: r.id };
	return r;
}

export function pagesOf(s: Route[]): Route[] {
	const out: Route[] = [];
	for (const r of s.slice(tabStart(s))) {
		const p = pageOf(r);
		if (!p) continue;
		const prev = out[out.length - 1];
		if (prev && hrefFor(prev) === hrefFor(p)) continue;
		out.push(p);
	}
	return out;
}
