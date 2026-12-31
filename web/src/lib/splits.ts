import type { TerminalMode } from "../api/types.ts";
import { batch, signal } from "../base/signals.ts";
import {
	readJsonStorage,
	readStorage,
	removeStorage,
	writeJsonStorage,
	writeStorage,
} from "../base/storage.ts";
import { hrefFor, navigate, type Route, route } from "./router.ts";

export type SplitLayout = "horizontal" | "vertical" | "grid";

export interface SplitPane {
	id: string;
	route: Route;
	title?: string;
}

export interface TerminalDrawerState {
	agentId: string;
	mode: TerminalMode;
	nonce: number;
	paneId?: string | null;
}

const SPLITS_KEY = "pulsar.splits.v1";
const TERM_HEIGHT_KEY = "pulsar.termHeight.v1";
export const MAX_PANES = 4;
export const MIN_PANE_PCT = 15;
export const TERM_HEIGHT_DEFAULT = 280;
export const TERM_HEIGHT_MIN = 180;
export const TERM_HEIGHT_MAX = 620;

let seq = 0;
function nextId(): string {
	return `p${Date.now().toString(36)}${(++seq).toString(36)}`;
}

export function equalSizes(n: number): number[] {
	if (n <= 1) return [100];
	const base = Math.floor(1000 / n) / 10;
	const arr = Array.from({ length: n }, () => base);
	const sum = arr.reduce((a, b) => a + b, 0);
	arr[n - 1] = Math.round((arr[n - 1]! + (100 - sum)) * 10) / 10;
	return arr;
}

function normalizeSizes(sizes: unknown, count: number): number[] {
	if (!Array.isArray(sizes) || sizes.length !== count) return equalSizes(count);
	const nums = sizes.map((v) =>
		typeof v === "number" && Number.isFinite(v) && v >= MIN_PANE_PCT ? v : 0,
	);
	const total = nums.reduce((a, b) => a + b, 0);
	if (total <= 0 || nums.some((v) => v <= 0)) return equalSizes(count);
	return nums.map((v) => Math.round((v / total) * 1000) / 10);
}

interface PersistedSplits {
	panes: SplitPane[];
	activeId: string;
	layout: SplitLayout;
	sizes: number[];
	maximizedId: string | null;
}

function isRoute(v: unknown): v is Route {
	return Boolean(
		v && typeof v === "object" && typeof (v as Route).view === "string",
	);
}

function loadSplits(): PersistedSplits {
	const fallback: PersistedSplits = {
		panes: [{ id: "p0", route: route.peek() }],
		activeId: "p0",
		layout: "horizontal",
		sizes: [100],
		maximizedId: null,
	};
	const data = readJsonStorage<Partial<PersistedSplits> | null>(
		SPLITS_KEY,
		null,
	);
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
			sizes: normalizeSizes(data.sizes, panes.length),
			maximizedId,
		},
		route.peek(),
	);
}

// The saved split can come from another tab: the page that this tab was
// opened with must be on screen, in its own pane or in the active one.
export function showRoute(
	saved: PersistedSplits,
	here: Route,
): PersistedSplits {
	const { panes, activeId, maximizedId } = saved;
	if (here.view === "home" || here.view === "broadcast") return saved;
	const shows = (p: SplitPane) => hrefFor(p.route) === hrefFor(here);
	if (panes.some((p) => p.id === activeId && shows(p))) return saved;
	const id = panes.find(shows)?.id;
	if (id) return { ...saved, activeId: id, maximizedId: maximizedId && id };
	return {
		...saved,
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

function persistSplits() {
	const panes = splitPanes.peek();
	if (panes.length <= 1) {
		removeStorage(SPLITS_KEY);
		return;
	}
	const payload: PersistedSplits = {
		panes,
		activeId: activePaneId.peek(),
		layout: splitLayout.peek(),
		sizes: splitSizes.peek(),
		maximizedId: maximizedPaneId.peek(),
	};
	writeJsonStorage(SPLITS_KEY, payload);
}

export function openInSplit(nextRoute: Route, title?: string) {
	const panes = splitPanes.peek();
	if (panes.length <= 1) {
		const p1: SplitPane = {
			id: panes[0]?.id ?? nextId(),
			route: route.peek(),
		};
		const p2: SplitPane = {
			id: nextId(),
			route: nextRoute,
			...(title ? { title } : {}),
		};
		batch(() => {
			splitPanes.value = [p1, p2];
			activePaneId.value = p2.id;
			splitSizes.value = [50, 50];
			maximizedPaneId.value = null;
		});
		persistSplits();
		if (hrefFor(nextRoute) !== hrefFor(route.peek()))
			navigate(nextRoute, { replace: true });
		return;
	}
	if (panes.length < MAX_PANES) {
		addSplitPane(nextRoute, title);
		return;
	}
	setPaneRoute(activePaneId.peek(), nextRoute, title);
	if (hrefFor(nextRoute) !== hrefFor(route.peek()))
		navigate(nextRoute, { replace: true });
}

export function addSplitPane(nextRoute?: Route, title?: string) {
	const panes = splitPanes.peek();
	if (panes.length >= MAX_PANES) return;
	const target: Route = nextRoute ?? { view: "home" };
	const base: SplitPane[] =
		panes.length <= 1
			? [{ id: panes[0]?.id ?? nextId(), route: route.peek() }]
			: panes;
	const added: SplitPane = {
		id: nextId(),
		route: target,
		...(title ? { title } : {}),
	};
	const next = [...base, added];
	batch(() => {
		splitPanes.value = next;
		activePaneId.value = added.id;
		splitSizes.value = equalSizes(next.length);
		maximizedPaneId.value = null;
	});
	persistSplits();
	if (hrefFor(target) !== hrefFor(route.peek()))
		navigate(target, { replace: true });
}

export function closeSplitPane(id: string) {
	const panes = splitPanes.peek();
	if (panes.length <= 1) return;
	const idx = panes.findIndex((p) => p.id === id);
	if (idx < 0) return;
	const next = panes.filter((p) => p.id !== id);
	const nextActive =
		activePaneId.peek() === id
			? (next[Math.min(idx, next.length - 1)]?.id ?? next[0]!.id)
			: activePaneId.peek();
	const activeRoute = next.find((p) => p.id === nextActive)?.route;
	batch(() => {
		splitPanes.value = next;
		activePaneId.value = nextActive;
		splitSizes.value = equalSizes(next.length);
		if (maximizedPaneId.peek() === id || next.length <= 1)
			maximizedPaneId.value = null;
	});
	persistSplits();
	if (activeRoute && hrefFor(activeRoute) !== hrefFor(route.peek()))
		navigate(activeRoute, { replace: true });
}

export function exitSplit() {
	const panes = splitPanes.peek();
	if (panes.length <= 1) return;
	const active = panes.find((p) => p.id === activePaneId.peek()) ?? panes[0]!;
	batch(() => {
		splitPanes.value = [active];
		activePaneId.value = active.id;
		splitSizes.value = [100];
		maximizedPaneId.value = null;
	});
	persistSplits();
	if (hrefFor(active.route) !== hrefFor(route.peek()))
		navigate(active.route, { replace: true });
}

export function setActivePane(id: string) {
	const panes = splitPanes.peek();
	const pane = panes.find((p) => p.id === id);
	if (!pane) return;
	if (activePaneId.peek() !== id) {
		batch(() => {
			activePaneId.value = id;
			// Only the maximized pane is on screen, so it follows the active one.
			if (maximizedPaneId.peek()) maximizedPaneId.value = id;
		});
		persistSplits();
	}
	if (panes.length > 1 && hrefFor(pane.route) !== hrefFor(route.peek())) {
		navigate(pane.route, { replace: true });
	}
}

export function setPaneRoute(id: string, nextRoute: Route, title?: string) {
	const panes = splitPanes.peek();
	const idx = panes.findIndex((p) => p.id === id);
	if (idx < 0) return;
	const cur = panes[idx]!;
	if (
		hrefFor(cur.route) === hrefFor(nextRoute) &&
		(title === undefined || cur.title === title)
	)
		return;
	const updated: SplitPane = {
		id: cur.id,
		route: nextRoute,
		...(title !== undefined ? { title } : {}),
	};
	const next = panes.slice();
	next[idx] = updated;
	splitPanes.value = next;
	persistSplits();
}

export function setSplitLayout(layout: SplitLayout) {
	if (splitLayout.peek() === layout) return;
	const n = splitPanes.peek().length;
	const nextSizes = layout === "grid" && n === 3 ? [25, 25, 50] : equalSizes(n);
	batch(() => {
		splitLayout.value = layout;
		splitSizes.value = nextSizes;
		maximizedPaneId.value = null;
	});
	persistSplits();
}

export function setSplitSizes(sizes: number[], save = true) {
	const normalized = normalizeSizes(sizes, splitPanes.peek().length);
	splitSizes.value = normalized;
	if (save) persistSplits();
}

export function resetSplitSizes() {
	const n = splitPanes.peek().length;
	const nextSizes =
		splitLayout.peek() === "grid" && n === 3 ? [25, 25, 50] : equalSizes(n);
	setSplitSizes(nextSizes, true);
}

export function toggleMaximizePane(id: string) {
	const panes = splitPanes.peek();
	if (!panes.some((p) => p.id === id)) return;
	maximizedPaneId.value = maximizedPaneId.peek() === id ? null : id;
	persistSplits();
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
