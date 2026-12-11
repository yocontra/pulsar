import { keys } from "../../data/keys.ts";
import type { TranscriptData } from "../../data/patch.ts";
import { fetchEarlierTranscript } from "../../data/queries.ts";
import { queryClient } from "../../data/runtime.ts";

function held(agentId: string): TranscriptData | undefined {
	return queryClient.getQueryData<TranscriptData>(keys.transcript(agentId));
}

function whenCache(check: () => boolean, ms: number): Promise<boolean> {
	if (check()) return Promise.resolve(true);
	return new Promise((resolve) => {
		const off = queryClient.getQueryCache().subscribe(() => {
			if (!check()) return;
			off();
			clearTimeout(t);
			resolve(true);
		});
		const t = setTimeout(() => {
			off();
			resolve(check());
		}, ms);
	});
}

function whenElement(
	root: Element,
	find: () => HTMLElement | null,
	ms: number,
): Promise<HTMLElement | null> {
	const now = find();
	if (now) return Promise.resolve(now);
	return new Promise((resolve) => {
		const obs = new MutationObserver(() => {
			const el = find();
			if (!el) return;
			obs.disconnect();
			clearTimeout(t);
			resolve(el);
		});
		obs.observe(root, { childList: true, subtree: true });
		const t = setTimeout(() => {
			obs.disconnect();
			resolve(find());
		}, ms);
	});
}

export function eventElement(
	root: Element,
	eventId: string,
): HTMLElement | null {
	const id = CSS.escape(eventId);
	for (const sel of [
		`[data-ev-id="${id}"]`,
		`[data-msg-id="${id}"]`,
		`[data-ev-ids~="${id}"]`,
	]) {
		const el = root.querySelector<HTMLElement>(sel);
		if (el) return el;
	}
	return null;
}

export async function reveal(
	root: Element,
	agentId: string,
	eventId: string,
	signal: AbortSignal,
): Promise<HTMLElement | null> {
	const has = () =>
		held(agentId)?.events.some((e) => e.id === eventId) ?? false;
	if (!(await whenCache(() => held(agentId) !== undefined, 10_000)))
		return null;
	const visited = new Set<string>();
	while (!has() && !signal.aborted) {
		const cursor = held(agentId)?.cursor;
		if (!cursor || visited.has(cursor)) break;
		visited.add(cursor);
		await fetchEarlierTranscript(queryClient, agentId, signal);
	}
	if (signal.aborted || !has()) return null;
	dispatchEvent(
		new CustomEvent("pulsar:show-event", { detail: { agentId, eventId } }),
	);
	const el = await whenElement(root, () => eventElement(root, eventId), 3000);
	if (!el || signal.aborted) return null;
	for (
		let parent = el.parentElement;
		parent && parent !== root;
		parent = parent.parentElement
	)
		if (parent instanceof HTMLDetailsElement) parent.open = true;
	el.dispatchEvent(new CustomEvent("pulsar:stop-follow", { bubbles: true }));
	el.scrollIntoView({ block: "center" });
	pin(el, signal);
	return el;
}

function scrollParent(el: HTMLElement): HTMLElement | null {
	for (let p = el.parentElement; p; p = p.parentElement) {
		const y = getComputedStyle(p).overflowY;
		if ((y === "auto" || y === "scroll") && p.scrollHeight > p.clientHeight)
			return p;
	}
	return null;
}

function inView(el: HTMLElement, scroller: HTMLElement): boolean {
	const r = el.getBoundingClientRect();
	const box = scroller.getBoundingClientRect();
	const cs = getComputedStyle(scroller);
	const top = box.top + (Number.parseFloat(cs.scrollPaddingTop) || 0);
	const bottom = box.bottom - (Number.parseFloat(cs.scrollPaddingBottom) || 0);
	if (r.height >= bottom - top) return r.top < bottom && r.bottom > top;
	return r.top >= top && r.bottom <= bottom;
}

const SCROLL_KEYS = new Set([
	"ArrowUp",
	"ArrowDown",
	"PageUp",
	"PageDown",
	"Home",
	"End",
	" ",
]);

function pin(el: HTMLElement, signal: AbortSignal) {
	const scroller = scrollParent(el);
	if (!scroller) return;
	let frame = 0;
	const check = () => {
		cancelAnimationFrame(frame);
		frame = requestAnimationFrame(() => {
			if (signal.aborted || !el.isConnected) return stop();
			if (inView(el, scroller)) return;
			el.dispatchEvent(
				new CustomEvent("pulsar:stop-follow", { bubbles: true }),
			);
			el.scrollIntoView({ block: "center" });
		});
	};
	const ro = new ResizeObserver(check);
	ro.observe(scroller);
	for (const child of scroller.children) ro.observe(child);
	ro.observe(el);
	const key = (e: KeyboardEvent) => {
		const t = e.target as HTMLElement | null;
		if (t?.closest("input, textarea, [contenteditable]")) return;
		if (SCROLL_KEYS.has(e.key)) stop();
	};
	const stop = () => {
		cancelAnimationFrame(frame);
		ro.disconnect();
		scroller.removeEventListener("scroll", check);
		scroller.removeEventListener("wheel", stop);
		scroller.removeEventListener("touchstart", stop);
		scroller.removeEventListener("pointerdown", stop);
		removeEventListener("keydown", key, true);
		signal.removeEventListener("abort", stop);
	};
	scroller.addEventListener("scroll", check, { passive: true });
	scroller.addEventListener("wheel", stop, { passive: true });
	scroller.addEventListener("touchstart", stop, { passive: true });
	scroller.addEventListener("pointerdown", stop);
	addEventListener("keydown", key, true);
	signal.addEventListener("abort", stop);
	check();
}

const ALL = "pulsar-find";
const CURRENT = "pulsar-find-current";

function escapeRe(s: string) {
	return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function wordRanges(
	root: Node,
	terms: string[],
	prefix: boolean,
	skip: Element | null,
): Range[] {
	if (terms.length === 0) return [];
	const last = terms.length - 1;
	const re = new RegExp(
		terms
			.map(
				(t, i) =>
					`(?<![\\p{L}\\p{N}])${escapeRe(t)}${prefix && i === last ? "[\\p{L}\\p{N}]*" : "(?![\\p{L}\\p{N}])"}`,
			)
			.join("|"),
		"giu",
	);
	const out: Range[] = [];
	const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
	for (let n = walker.nextNode(); n; n = walker.nextNode()) {
		if (skip?.contains(n)) continue;
		const text = n.nodeValue ?? "";
		for (const m of text.matchAll(re)) {
			const r = document.createRange();
			r.setStart(n, m.index);
			r.setEnd(n, m.index + m[0].length);
			out.push(r);
			if (out.length > 2000) return out;
		}
	}
	return out;
}

interface HighlightRegistry {
	set(name: string, h: unknown): void;
	delete(name: string): void;
}
const registry = (): HighlightRegistry | null =>
	(globalThis.CSS as unknown as { highlights?: HighlightRegistry })
		.highlights ?? null;
const HighlightCtor = (): (new (...r: Range[]) => unknown) | null =>
	(globalThis as unknown as { Highlight?: new (...r: Range[]) => unknown })
		.Highlight ?? null;

export function highlight(
	root: Element,
	current: Element | null,
	words: { terms: string[]; prefix: boolean },
	skip: Element | null,
) {
	for (const el of root.querySelectorAll("[data-find-current]"))
		if (el !== current) el.removeAttribute("data-find-current");
	current?.setAttribute("data-find-current", "");
	const reg = registry();
	const H = HighlightCtor();
	if (!reg || !H) return;
	const all = wordRanges(root, words.terms, words.prefix, skip);
	reg.set(ALL, new H(...all));
	reg.set(
		CURRENT,
		new H(
			...(current ? all.filter((r) => current.contains(r.startContainer)) : []),
		),
	);
}

export function clearHighlight() {
	for (const el of document.querySelectorAll("[data-find-current]"))
		el.removeAttribute("data-find-current");
	const reg = registry();
	reg?.delete(ALL);
	reg?.delete(CURRENT);
}
