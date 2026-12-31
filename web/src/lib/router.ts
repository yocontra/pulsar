import { signal } from "../base/signals.ts";
import { hrefFor, onPageName, parseHash, type Route } from "./hash.ts";
import { leaving, losesText } from "./leave.ts";

export { hrefFor, parseHash, type Route };

const HOME: Route = { view: "home" };
const first = parseHash(globalThis.location?.hash ?? "");
const depthOf = (state: unknown) => {
	const d = (state as { depth?: unknown } | null)?.depth;
	return typeof d === "number" ? d : null;
};
const bootDepth = depthOf(globalThis.history?.state);
let depth = bootDepth ?? 0;
// The place of an entry in the history. A page from a link has the depth of
// the page before it, so the depth does not tell if a pop goes back.
const seqOf = (state: unknown) => {
	const n = (state as { seq?: unknown } | null)?.seq;
	return typeof n === "number" ? n : depthOf(state);
};
let seq = seqOf(globalThis.history?.state) ?? 0;
// An entry without a depth was just added by a link or the address bar.
if (bootDepth === null && globalThis.location)
	globalThis.history?.replaceState?.({ ...history.state, depth, seq }, "");

export const route = signal<Route>(first);
export const stack = signal<Route[]>(
	first.view === "home"
		? [first]
		: first.view === "settings" && first.section
			? [HOME, { view: "settings" }, first]
			: [HOME, first],
);
export const motion = signal<"push" | "pop" | "none">("none");

onPageName(() => {
	const v = route.value.view;
	if ((v !== "home" && v !== "notfound") || !globalThis.location) return;
	const r = parseHash(location.hash);
	if (r.view !== "page") return;
	route.value = r;
	stack.value = [HOME, r];
});
let pendingPop: "pop" | "none" | null = null;
let pendingHome = false;
let overlayBack: (() => void) | null = null;
// Pops this module asked for, to drop the history entry of a closed overlay.
// The event comes later: an overlay that opened in between (a confirm after a
// menu) must not be closed by it.
let ownPops = 0;
let afterOwnPop: (() => void) | null = null;
const pushOverlay = () =>
	history.pushState({ ...history.state, depth, pulsarOverlay: true }, "");

export function holdOverlayBack(onBack: () => void): () => void {
	if (!history.state?.pulsarOverlay) pushOverlay();
	overlayBack = onBack;
	return () => {
		if (overlayBack !== onBack) return;
		overlayBack = null;
		if (history.state?.pulsarOverlay) {
			ownPops++;
			history.back();
		}
	};
}

addEventListener("popstate", (e) => {
	const own = ownPops > 0;
	if (own) {
		ownPops--;
		// The entry of the closed overlay is gone: the open one gets its own.
		if (overlayBack)
			queueMicrotask(() => {
				if (overlayBack && !history.state?.pulsarOverlay) pushOverlay();
			});
	} else {
		const closeOverlay = overlayBack;
		overlayBack = null;
		closeOverlay?.();
	}
	const next = parseHash(location.hash);
	const state = (e as Event & { state?: unknown }).state;
	let d = depthOf(state);
	const added = d === null && hrefFor(next) !== hrefFor(route.peek());
	d ??= depth;
	const to = added ? seq + 1 : (seqOf(state) ?? seq);
	const s = stack.value;
	const top = s.length - 1;
	const base = top - depth;
	const at = Math.max(0, base + d);
	let ns =
		at < top
			? [...s.slice(0, at), next]
			: at > top
				? [...s, next]
				: [...s.slice(0, top), next];
	if (next.view === "home") ns = [next];
	else if (ns[0]?.view !== "home") ns = [HOME, ...ns];
	const by = to - seq;
	if (!own && by !== 0 && losesText((t) => t.staysIn(ns))) {
		// The browser is already on the other entry: go back to this page, then ask.
		pendingPop = null;
		ownPops++;
		afterOwnPop = () =>
			leaving(
				(t) => t.staysIn(ns),
				() => {
					if (added) location.hash = hrefFor(next);
					else if (by < 0) goBack(-by);
					else history.go(by);
				},
			);
		history.go(-by);
		return;
	}
	if (own && ownPops === 0 && afterOwnPop) {
		queueMicrotask(afterOwnPop);
		afterOwnPop = null;
	}
	if (depthOf(state) === null)
		history.replaceState({ ...(state ?? {}), depth: d, seq: to }, "");
	seq = to;
	stack.value = ns;
	motion.value = at < top ? (pendingPop ?? "none") : "none";
	pendingPop = null;
	depth = d;
	route.value = next;
	if (pendingHome && d === 0) {
		pendingHome = false;
		if (next.view !== "home") {
			history.replaceState({ depth: 0, seq }, "", "#/");
			stack.value = [HOME];
			route.value = HOME;
		}
	}
});

export function navigate(
	r: Route,
	opts: {
		replace?: boolean;
		animated?: boolean;
	} = {},
) {
	if (r.view === "agent" && r.id.includes("/sub:"))
		r = { ...r, view: "subagent" };
	const href = hrefFor(r);
	if (href === location.hash || (href === "#/" && !location.hash)) {
		route.value = r;
		return;
	}
	const s = stack.peek();
	leaving(
		(t) => t.staysIn([...(opts.replace ? s.slice(0, -1) : s), r]),
		() => show(r, href, opts),
	);
}

function show(
	r: Route,
	href: string,
	opts: { replace?: boolean; animated?: boolean },
) {
	const current = route.peek();
	const workspaceOf = (r: Route) =>
		r.view === "changes"
			? r.id
			: r.view === "page" && r.name === "file"
				? r.arg
				: null;
	const workspace = workspaceOf(r);
	const reviewChild =
		workspace &&
		(current.view === "subagent"
			? current.id
			: workspaceOf(current) === workspace
				? history.state?.reviewChild
				: null);
	const origin = reviewChild ? { reviewChild } : {};
	const fromOverlay = history.state?.pulsarOverlay === true;
	const closeOverlay = overlayBack;
	overlayBack = null;
	if (opts.replace && !fromOverlay) {
		history.replaceState({ depth, seq, ...origin }, "", href);
		stack.value = [...stack.value.slice(0, -1), r];
		motion.value = "none";
	} else {
		const state = { depth: ++depth, seq: ++seq, ...origin };
		if (fromOverlay) history.replaceState(state, "", href);
		else history.pushState(state, "", href);
		stack.value = [...stack.value, r];
		motion.value = opts.animated === false ? "none" : "push";
	}
	route.value = r;
	closeOverlay?.();
}

export function seatHome() {
	const s = stack.value;
	if (depth !== 0 || s.length !== 2 || s[0]?.view !== "home") return;
	const href = location.hash;
	history.replaceState({ depth: 0, seq }, "", "#/");
	history.pushState({ depth: 1, seq: ++seq }, "", href);
	depth = 1;
}

/** An overlay that still closes has one more history entry on top. */
function goBack(n: number) {
	const close = history.state?.pulsarOverlay ? overlayBack : null;
	if (close) overlayBack = null;
	history.go(close ? -n - 1 : -n);
	close?.();
}

/** True when the page under this one can come back with no question. */
export const canLeave = () => !losesText((t) => t.staysIn(under(1)));

function under(n: number): Route[] {
	const s = stack.peek().slice(0, -n);
	return s.length ? s : [HOME];
}

export function backBy(n: number) {
	if (n <= 0) return;
	leaving(
		(t) => t.staysIn(under(n)),
		() => popBy(n),
	);
}

function popBy(n: number) {
	const k = Math.min(n, depth);
	if (k > 0) {
		if (k < n) pendingHome = true;
		goBack(k);
	} else {
		history.replaceState({ depth: 0, seq }, "", "#/");
		stack.value = [HOME];
		motion.value = "none";
		route.value = HOME;
	}
}

export function back(opts: { animated?: boolean } | object = {}) {
	leaving(
		(t) => t.staysIn(under(1)),
		() => pop(opts),
	);
}

function pop(opts: { animated?: boolean } | object) {
	const how = "animated" in opts && opts.animated === false ? "none" : "pop";
	if (
		depth === 0 &&
		route.peek().view === "settings" &&
		stack.peek().at(-2)?.view === "settings"
	) {
		history.replaceState({ depth: 0, seq }, "", "#/settings");
		stack.value = [HOME, { view: "settings" }];
		motion.value = how;
		route.value = { view: "settings" };
		return;
	}
	if (depth > 0) {
		pendingPop = how;
		const sub = (history.state as { sub?: boolean } | null)?.sub;
		goBack(sub ? 2 : 1);
	} else {
		history.replaceState({ depth: 0, seq }, "", "#/");
		stack.value = [HOME];
		motion.value = how;
		route.value = HOME;
	}
}
