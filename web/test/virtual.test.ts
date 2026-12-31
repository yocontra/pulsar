import { expect, test } from "bun:test";
import { Virtualizer } from "@tanstack/virtual-core";
import { place, scrollTarget, visibleRange } from "../src/lib/virtual.ts";

// The tree list must place and scroll rows as TanStack Virtual does.
function library(sizes: number[], top: number, height: number, max: number) {
	let scrolledTo: number | undefined;
	const el = {
		scrollHeight: max + height,
		clientHeight: height,
		ownerDocument: {
			defaultView: {
				requestAnimationFrame: () => 1,
				cancelAnimationFrame: () => {},
			},
		},
	} as unknown as HTMLElement;
	const v = new Virtualizer<HTMLElement, HTMLElement>({
		count: sizes.length,
		getScrollElement: () => el,
		estimateSize: (i) => sizes[i]!,
		getItemKey: (i) => `k${i}`,
		overscan: 0,
		initialOffset: top,
		observeElementRect: (_, cb) => cb({ width: 0, height }),
		observeElementOffset: (_, cb) => cb(top, false),
		scrollToFn: (to) => {
			scrolledTo = to;
		},
	});
	v._willUpdate();
	return {
		items: v.getVirtualItems().map(({ index, key, start, size, end }) => ({
			index,
			key: String(key),
			start,
			size,
			end,
		})),
		total: v.getTotalSize(),
		target: (i: number) => {
			v.scrollToIndex(i, { align: "auto" });
			return scrolledTo;
		},
	};
}

test("the tree list matches TanStack Virtual for fixed row heights", () => {
	let seed = 7;
	const rand = (n: number) => {
		seed = (seed * 48271) % 2147483647;
		return seed % n;
	};
	const heights = [26, 32, 40, 44, 50];
	for (let round = 0; round < 400; round++) {
		const sizes = Array.from({ length: rand(60) }, () => heights[rand(5)]!);
		const height = rand(8) === 0 ? 0 : rand(700);
		const all = place(
			sizes.length,
			(i) => sizes[i]!,
			(i) => `k${i}`,
		);
		const total = all.at(-1)?.end ?? 0;
		const max = Math.max(0, total - height);
		// Row edges are the cases where the two can differ.
		const edge = all[rand(sizes.length || 1)]?.start ?? 0;
		const top = Math.min(max, rand(2) ? edge : rand(max + 1));
		const view = { top, height };
		const lib = library(sizes, top, height, max);
		const range = visibleRange(all, view);
		expect(range ? all.slice(range[0], range[1] + 1) : []).toEqual(lib.items);
		expect(total).toBe(lib.total);
		for (let i = 0; i < sizes.length; i++)
			expect(scrollTarget(all, i, view, max)).toBe(lib.target(i)!);
	}
});
