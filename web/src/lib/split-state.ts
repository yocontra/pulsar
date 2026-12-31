import type { Route } from "./router.ts";

export type SplitLayout = "horizontal" | "vertical" | "grid";

export interface SplitPane {
	id: string;
	route: Route;
	title?: string;
}

/**
 * The split workspace. `activeId` is one of the panes, `sizes` has one number
 * for each pane, and `maximizedId` is null or the active pane.
 */
export interface SplitState {
	panes: SplitPane[];
	activeId: string;
	layout: SplitLayout;
	sizes: number[];
	maximizedId: string | null;
}

export type SplitEvent =
	/** `here` is the page on screen: a single pane does not keep its route. */
	| { type: "add"; pane: SplitPane; here: Route }
	| { type: "close"; id: string }
	/** Leaves only the active pane. */
	| { type: "exit" }
	| { type: "activate"; id: string }
	/** Puts another page in a pane that is open. */
	| { type: "show"; pane: SplitPane }
	| { type: "layout"; layout: SplitLayout }
	| { type: "resize"; sizes: number[] }
	| { type: "toggle-maximize"; id: string };

export const MAX_PANES = 4;
export const MIN_PANE_PCT = 15;

export function equalSizes(n: number): number[] {
	if (n <= 1) return [100];
	const base = Math.floor(1000 / n) / 10;
	const arr = Array.from({ length: n }, () => base);
	const sum = arr.reduce((a, b) => a + b, 0);
	arr[n - 1] = Math.round((arr[n - 1]! + (100 - sum)) * 10) / 10;
	return arr;
}

export const defaultSizes = (layout: SplitLayout, n: number) =>
	layout === "grid" && n === 3 ? [25, 25, 50] : equalSizes(n);

export function normalizeSizes(
	sizes: unknown,
	count: number,
	layout: SplitLayout,
): number[] {
	// A grid pane can be 15% of a row that is 15% high.
	const min = layout === "grid" ? 2 : MIN_PANE_PCT;
	if (
		!Array.isArray(sizes) ||
		sizes.length !== count ||
		!sizes.every((v) => Number.isFinite(v) && v >= min)
	)
		return defaultSizes(layout, count);
	const nums = sizes as number[];
	const total = nums.reduce((a, b) => a + b, 0);
	return nums.map((v) => Math.round((v / total) * 1000) / 10);
}

/** The next split workspace, or null when the event is not allowed. */
export function splitTransition(
	state: SplitState,
	event: SplitEvent,
): SplitState | null {
	const { panes, activeId, layout, maximizedId } = state;
	switch (event.type) {
		case "add": {
			if (panes.length >= MAX_PANES) return null;
			const base =
				panes.length === 1 ? [{ id: panes[0]!.id, route: event.here }] : panes;
			return {
				panes: [...base, event.pane],
				activeId: event.pane.id,
				layout,
				sizes: defaultSizes(layout, base.length + 1),
				maximizedId: null,
			};
		}
		case "close": {
			const at = panes.findIndex((p) => p.id === event.id);
			if (at < 0 || panes.length <= 1) return null;
			const left = panes.filter((p) => p.id !== event.id);
			return {
				panes: left,
				activeId:
					activeId === event.id
						? left[Math.min(at, left.length - 1)]!.id
						: activeId,
				layout,
				sizes: defaultSizes(layout, left.length),
				maximizedId:
					maximizedId === event.id || left.length === 1 ? null : maximizedId,
			};
		}
		case "exit": {
			if (panes.length <= 1) return null;
			const active = panes.find((p) => p.id === activeId) ?? panes[0]!;
			return {
				panes: [active],
				activeId: active.id,
				layout,
				sizes: [100],
				maximizedId: null,
			};
		}
		case "activate":
			if (!panes.some((p) => p.id === event.id)) return null;
			// Only the maximized pane is on screen, so it follows the active one.
			return {
				...state,
				activeId: event.id,
				maximizedId: maximizedId && event.id,
			};
		case "show":
			if (!panes.some((p) => p.id === event.pane.id)) return null;
			return {
				...state,
				panes: panes.map((p) => (p.id === event.pane.id ? event.pane : p)),
			};
		case "layout":
			if (layout === event.layout) return null;
			return {
				...state,
				layout: event.layout,
				sizes: defaultSizes(event.layout, panes.length),
				maximizedId: null,
			};
		case "resize":
			return {
				...state,
				sizes: normalizeSizes(event.sizes, panes.length, layout),
			};
		case "toggle-maximize":
			if (panes.length <= 1 || !panes.some((p) => p.id === event.id))
				return null;
			return {
				...state,
				activeId: event.id,
				maximizedId: maximizedId === event.id ? null : event.id,
			};
	}
}
