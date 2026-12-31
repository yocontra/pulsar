import type { TerminalMode } from "../api/types.ts";
import { batch, signal } from "../base/signals.ts";
import {
	readJsonStorage,
	readStorage,
	removeStorage,
	writeJsonStorage,
	writeStorage,
} from "../base/storage.ts";
import { leaving } from "./leave.ts";
import { hrefFor, navigate, type Route, route } from "./router.ts";
import {
	defaultSizes,
	MAX_PANES,
	normalizeSizes,
	type SplitEvent,
	type SplitLayout,
	type SplitPane,
	type SplitState,
	splitTransition,
} from "./split-state.ts";

export type { SplitLayout, SplitPane } from "./split-state.ts";
export { MAX_PANES, MIN_PANE_PCT } from "./split-state.ts";

export interface TerminalDrawerState {
	agentId: string;
	mode: TerminalMode;
	nonce: number;
	paneId?: string | null;
}

const SPLITS_KEY = "pulsar.splits.v1";
const TERM_HEIGHT_KEY = "pulsar.termHeight.v1";
export const TERM_HEIGHT_DEFAULT = 280;
export const TERM_HEIGHT_MIN = 180;
export const TERM_HEIGHT_MAX = 620;

let seq = 0;
function nextId(): string {
	return `p${Date.now().toString(36)}${(++seq).toString(36)}`;
}

function isRoute(v: unknown): v is Route {
	return Boolean(
		v && typeof v === "object" && typeof (v as Route).view === "string",
	);
}

function loadSplits(): SplitState {
	const fallback: SplitState = {
		panes: [{ id: "p0", route: route.peek() }],
		activeId: "p0",
		layout: "horizontal",
		sizes: [100],
		maximizedId: null,
	};
	const data = readJsonStorage<Partial<SplitState> | null>(SPLITS_KEY, null);
	if (!data || !Array.isArray(data.panes) || data.panes.length === 0)
		return fallback;
	const panes: SplitPane[] = [];
	const seen = new Set<string>();
	for (const p of data.panes.slice(0, MAX_PANES)) {
		if (
			!p ||
			typeof p.id !== "string" ||
			!p.id ||
			seen.has(p.id) ||
			!isRoute(p.route)
		)
			continue;
		seen.add(p.id);
		panes.push({
			id: p.id,
			route: p.route,
			...(typeof p.title === "string" ? { title: p.title } : {}),
		});
	}
	if (panes.length === 0) return fallback;
	const layout: SplitLayout =
		data.layout === "vertical" || data.layout === "grid"
			? data.layout
			: "horizontal";
	const activeId =
		typeof data.activeId === "string" && seen.has(data.activeId)
			? data.activeId
			: panes[0]!.id;
	const maximizedId =
		typeof data.maximizedId === "string" &&
		panes.length > 1 &&
		seen.has(data.maximizedId)
			? data.maximizedId
			: null;
	return showRoute(
		{
			panes,
			activeId,
			layout,
			sizes: normalizeSizes(data.sizes, panes.length, layout),
			maximizedId,
		},
		route.peek(),
	);
}

// The saved split can come from another tab: the page that this tab was
// opened with must be on screen, in its own pane or in the active one.
export function showRoute(saved: SplitState, here: Route): SplitState {
	const { panes, activeId } = saved;
	// An older version could save a maximized pane that was not the active one.
	const activate = (id: string) =>
		splitTransition(saved, { type: "activate", id }) ?? saved;
	const shows = (p: SplitPane) => hrefFor(p.route) === hrefFor(here);
	if (
		here.view === "home" ||
		here.view === "broadcast" ||
		panes.some((p) => p.id === activeId && shows(p))
	)
		return activate(activeId);
	const id = panes.find(shows)?.id;
	if (id) return activate(id);
	return {
		...activate(activeId),
		panes: panes.map((p) =>
			p.id === activeId ? { id: p.id, route: here } : p,
		),
	};
}

const initial = loadSplits();
export const splitPanes = signal<SplitPane[]>(initial.panes);
export const activePaneId = signal<string>(initial.activeId);
export const splitLayout = signal<SplitLayout>(initial.layout);
export const splitSizes = signal<number[]>(initial.sizes);
export const maximizedPaneId = signal<string | null>(initial.maximizedId);

const current = (): SplitState => ({
	panes: splitPanes.peek(),
	activeId: activePaneId.peek(),
	layout: splitLayout.peek(),
	sizes: splitSizes.peek(),
	maximizedId: maximizedPaneId.peek(),
});

/** Applies one event to the workspace, then runs `after`. False when it is not allowed. */
function change(event: SplitEvent, save = true, after?: () => void): boolean {
	const now = current();
	const next = splitTransition(now, event);
	if (!next) return false;
	leaving(
		(t) => t.staysInPanes(now, next),
		() => {
			apply(next, save);
			after?.();
		},
	);
	return true;
}

function apply(next: SplitState, save: boolean) {
	batch(() => {
		splitPanes.value = next.panes;
		activePaneId.value = next.activeId;
		splitLayout.value = next.layout;
		splitSizes.value = next.sizes;
		maximizedPaneId.value = next.maximizedId;
	});
	if (save) {
		if (next.panes.length <= 1) removeStorage(SPLITS_KEY);
		else writeJsonStorage(SPLITS_KEY, next);
	}
}

/** Puts the page of the active pane in the address. */
function followActive() {
	const { panes, activeId } = current();
	const next = panes.find((p) => p.id === activeId)?.route;
	if (next && hrefFor(next) !== hrefFor(route.peek()))
		navigate(next, { replace: true });
}

export function openInSplit(nextRoute: Route, title?: string) {
	if (splitPanes.peek().length < MAX_PANES) {
		addSplitPane(nextRoute, title);
		return;
	}
	setPaneRoute(activePaneId.peek(), nextRoute, title, followActive);
}

export function addSplitPane(
	nextRoute: Route = { view: "home" },
	title?: string,
) {
	const pane: SplitPane = {
		id: nextId(),
		route: nextRoute,
		...(title ? { title } : {}),
	};
	change({ type: "add", pane, here: route.peek() }, true, followActive);
}

export function closeSplitPane(id: string) {
	change({ type: "close", id }, true, followActive);
}

export function exitSplit() {
	change({ type: "exit" }, true, followActive);
}

export function setActivePane(id: string) {
	if (activePaneId.peek() !== id && !change({ type: "activate", id })) return;
	if (splitPanes.peek().length > 1) followActive();
}

export function setPaneRoute(
	id: string,
	nextRoute: Route,
	title?: string,
	after?: () => void,
) {
	const cur = splitPanes.peek().find((p) => p.id === id);
	if (
		!cur ||
		(hrefFor(cur.route) === hrefFor(nextRoute) &&
			(title === undefined || cur.title === title))
	) {
		after?.();
		return;
	}
	change(
		{
			type: "show",
			pane: {
				id,
				route: nextRoute,
				...(title !== undefined ? { title } : {}),
			},
		},
		true,
		after,
	);
}

export function setSplitLayout(layout: SplitLayout) {
	change({ type: "layout", layout });
}

export function setSplitSizes(sizes: number[], save = true) {
	change({ type: "resize", sizes }, save);
}

export function resetSplitSizes() {
	setSplitSizes(defaultSizes(splitLayout.peek(), splitPanes.peek().length));
}

export function toggleMaximizePane(id: string) {
	change({ type: "toggle-maximize", id }, true, followActive);
}

export function clampTermHeight(h: number): number {
	return Math.min(TERM_HEIGHT_MAX, Math.max(TERM_HEIGHT_MIN, Math.round(h)));
}

function loadTermHeight(): number {
	const v = Number(readStorage(TERM_HEIGHT_KEY));
	return Number.isFinite(v) && v > 0 ? clampTermHeight(v) : TERM_HEIGHT_DEFAULT;
}

export const termHeight = signal<number>(loadTermHeight());
export const terminalDrawer = signal<TerminalDrawerState | null>(null);

let termNonce = 0;

export function openTerminalDrawer(
	agentId: string,
	mode?: TerminalMode,
	paneId?: string | null,
) {
	terminalDrawer.value = {
		agentId,
		mode: mode ?? "attach",
		nonce: ++termNonce,
		paneId:
			paneId ?? (splitPanes.peek().length > 1 ? activePaneId.peek() : null),
	};
}

export function closeTerminalDrawer() {
	terminalDrawer.value = null;
}

export function toggleTerminalDrawer(
	agentId: string,
	mode?: TerminalMode,
	paneId?: string | null,
) {
	const cur = terminalDrawer.peek();
	if (cur && cur.agentId === agentId && (!mode || cur.mode === mode)) {
		closeTerminalDrawer();
		return;
	}
	openTerminalDrawer(agentId, mode, paneId);
}

export function setTermHeight(h: number, save = true) {
	const c = clampTermHeight(h);
	termHeight.value = c;
	if (!save) return;
	writeStorage(TERM_HEIGHT_KEY, String(c));
}

export function resetTermHeight() {
	setTermHeight(TERM_HEIGHT_DEFAULT, true);
}
