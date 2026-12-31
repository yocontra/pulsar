import { type RefObject, useLayoutEffect, useReducer, useRef } from "react";

export interface VirtualItem {
	index: number;
	key: string | number;
	start: number;
	size: number;
	end: number;
}

interface View {
	top: number;
	height: number;
}

/** Every row with its place in the list. Heights are known, never measured. */
export function place(
	count: number,
	sizeOf: (i: number) => number,
	keyOf: (i: number) => string | number,
): VirtualItem[] {
	const items: VirtualItem[] = [];
	let start = 0;
	for (let index = 0; index < count; index++) {
		const size = sizeOf(index);
		items.push({ index, key: keyOf(index), start, size, end: start + size });
		start += size;
	}
	return items;
}

/** The first and last row in view, or null when nothing can show. */
export function visibleRange(
	items: VirtualItem[],
	{ top, height }: View,
): [number, number] | null {
	if (!items.length || height <= 0) return null;
	let low = 0;
	let high = items.length - 1;
	while (low < high) {
		const mid = (low + high + 1) >> 1;
		if (items[mid]!.start <= top) low = mid;
		else high = mid - 1;
	}
	let last = low;
	while (last < items.length - 1 && items[last]!.end < top + height) last++;
	return [low, last];
}

/** Where to scroll to bring a row into view with the least movement. */
export function scrollTarget(
	items: VirtualItem[],
	index: number,
	{ top, height }: View,
	max: number,
): number {
	const item = items[index]!;
	let to: number;
	if (item.end >= top + height)
		to = index === items.length - 1 ? max : item.end - height;
	else if (item.start <= top) to = item.start;
	else return top;
	return Math.max(Math.min(max, to), 0);
}

/** Renders only the rows near the viewport of a list with known row heights. */
export function useVirtualList({
	scrollRef,
	count,
	sizeOf,
	keyOf,
	overscan,
}: {
	scrollRef: RefObject<HTMLElement | null>;
	count: number;
	sizeOf: (i: number) => number;
	keyOf: (i: number) => string | number;
	overscan: number;
}) {
	const [, rerender] = useReducer((x: number) => x + 1, 0);
	const view = useRef<View>({ top: 0, height: 0 }).current;
	const all = place(count, sizeOf, keyOf);
	const range = visibleRange(all, view);
	const shown = useRef({ all, range });
	useLayoutEffect(() => {
		shown.current = { all, range };
	});
	useLayoutEffect(() => {
		const el = scrollRef.current;
		if (!el) return;
		const update = () => {
			const { all, range } = shown.current;
			const next = visibleRange(all, view);
			if (next?.[0] !== range?.[0] || next?.[1] !== range?.[1]) rerender();
		};
		const resize = () => {
			view.height = el.offsetHeight;
			update();
		};
		const scroll = () => {
			view.top = el.scrollTop;
			update();
		};
		resize();
		const observer = new ResizeObserver(resize);
		observer.observe(el, { box: "border-box" });
		el.addEventListener("scroll", scroll, { passive: true });
		return () => {
			observer.disconnect();
			el.removeEventListener("scroll", scroll);
		};
	}, [scrollRef, view]);
	return {
		items: range
			? all.slice(Math.max(range[0] - overscan, 0), range[1] + overscan + 1)
			: [],
		total: all.at(-1)?.end ?? 0,
		scrollTo(index: number) {
			const el = scrollRef.current;
			if (!el || !all[index]) return;
			const max = el.scrollHeight - el.clientHeight;
			el.scrollTo({ top: scrollTarget(all, index, view, max) });
		},
	};
}
