import type { surfaceOf } from "@e2e-dev/web/engine";

export type AuditPage = ReturnType<
	NonNullable<ReturnType<typeof surfaceOf>>["page"]
>;

export async function settled(page: AuditPage) {
	let [last, stable] = [-1, Date.now()];
	for (const end = Date.now() + 10_000; Date.now() < end; ) {
		const n = await page.evaluate(
			() =>
				performance
					.getEntriesByType("resource")
					.filter((e) => !/\/api\//.test(e.name)).length,
		);
		if (n !== last) {
			last = n;
			stable = Date.now();
		} else if (Date.now() - stable >= 600) return;
		await page.waitForTimeout(100);
	}
}

export const animationsDone = (page: AuditPage) =>
	page.waitForFunction(() =>
		document
			.getAnimations()
			.every(
				(a) =>
					a.playState !== "running" ||
					a.effect?.getComputedTiming().endTime === Infinity,
			),
	);

export interface OverflowOffender {
	/** page: the document scrolls sideways. scroller: an ion-content or other
	 * vertical scroller is wider than its box. overlay: the same in a sheet,
	 * modal, dialog, popover or menu. scrollable: an `overflow-x: auto|scroll`
	 * box that is not on the allow-list has content to scroll to. clipped: an
	 * element is cut by an `overflow: hidden` ancestor. pushed: an element is
	 * past the right edge of its scroll container. offscreen: an element is past
	 * the right edge of the viewport. */
	kind:
		| "page"
		| "scroller"
		| "overlay"
		| "scrollable"
		| "clipped"
		| "pushed"
		| "offscreen";
	selector: string;
	text: string;
	scrollWidth: number;
	clientWidth: number;
	right?: number;
	edge?: number;
	/** For clipped and pushed: the container whose right edge is exceeded. */
	by?: string;
}

/** Boxes that may scroll sideways inside themselves: code, diffs, terminals,
 * Markdown tables and display math (web/DESIGN.md: only these may; the page
 * and sheets must not). `data-hscroll` marks any other deliberate scroller in
 * the source, so that each exception is visible in review. */
export const HSCROLL_ALLOW =
	'pre, .ds-code, .ds-diff, .ds-diff-scroll, .ds-term, .d-term-screen, .xterm, [data-streamdown="table-wrapper"], .katex-display, [data-hscroll]';

/** Every unintended horizontal overflow on the page as it is now (see
 * OverflowOffender for the kinds). Shadow roots are included. Hidden pages,
 * `aria-hidden`/`inert` subtrees and things moved off-screen with a transform
 * (closed drawers, carousels) are not reported. */
export async function horizontalOverflow(
	page: AuditPage,
	allow = HSCROLL_ALLOW,
): Promise<OverflowOffender[]> {
	return page.evaluate(async (ALLOW) => {
		type Off = {
			kind: string;
			selector: string;
			text: string;
			scrollWidth: number;
			clientWidth: number;
			right?: number;
			edge?: number;
			by?: string;
		};
		const OVERLAY =
			"ion-modal, ion-popover, ion-action-sheet, ion-alert, ion-picker, dialog[open], [role=dialog], [role=alertdialog], [role=menu], [role=listbox], [data-radix-popper-content-wrapper]";
		const SKIP =
			"[aria-hidden=true], [inert], .ion-page-hidden, .sr-only, .katex-mathml, #__device, [data-sonner-toaster], option, head";
		const HAS_BOX = "img, video, canvas, input, textarea, select";
		const ACTION =
			"button, a[href], [role=button], [role=tab], [role=switch], [role=checkbox], [role=menuitem], ion-button, summary";
		// Tailwind, Ionic and Konsta class names say nothing about the source.
		const UTIL =
			/^(?:[a-z0-9-]+:|\[|!|-)|^(?:flex|grid|block|inline|hidden|contents|relative|absolute|fixed|sticky|static|truncate|italic|uppercase|lowercase|capitalize|underline|group|peer|container|isolate|hydrated|ios|md|antialiased|border|rounded|shadow|transition|ring|outline|grow|shrink|invisible|visible|collapse|overscroll|button|item)$|^(?:[pm][xytblrse]?-(?=\d|\[|px|auto)|(?:ion|sc|k|plt|items|justify|self|place|gap|space|w|h|min|max|size|text|font|bg|border|rounded|overflow|shrink|grow|basis|flex|grid|inline|col|row|order|z|top|left|right|bottom|inset|opacity|transition|duration|ease|delay|cursor|select|whitespace|break|leading|tracking|shadow|ring|outline|fill|stroke|object|aspect|align|animate|pointer|scroll|touch|will|origin|scale|rotate|translate|divide|from|via|backdrop|blur|tabular|decoration|indent|float|clear|appearance|resize|snap|accent|caret|columns|hyphens|mix|drop|brightness|overscroll|lucide|button|item|inner)-)/;
		const SHELL =
			/^(?:div#app|ion-app|ion-nav|ion-router-outlet|ion-content|ion-tabs|slot|main|html|body)$/;
		const up = (el: Element): Element | null => {
			if (el.assignedSlot) return el.assignedSlot;
			if (el.parentElement) return el.parentElement;
			const root = el.getRootNode();
			return root instanceof ShadowRoot ? root.host : null;
		};
		const within = (el: Element, sel: string) => {
			for (let n: Element | null = el; n; n = up(n))
				if (n.matches(sel)) return n;
			return null;
		};
		const name = (el: Element) => {
			const raw = (typeof el.className === "string" ? el.className : "")
				.trim()
				.split(/\s+/)
				.filter(Boolean);
			const cls = raw.filter((c) => !UTIL.test(c)).slice(0, 3);
			const tid = el.getAttribute("data-testid");
			const id =
				el.id && !/[:\d]{3,}|^:|^radix-/.test(el.id) ? `#${el.id}` : "";
			const slot = el.getAttribute("data-slot");
			const named = cls.length || tid || id || slot;
			const label = !named && el.getAttribute("aria-label");
			const role = !named && !label && el.getAttribute("role");
			return `${el.tagName.toLowerCase()}${id}${cls.map((c) => `.${c}`).join("")}${tid ? `[data-testid=${tid}]` : ""}${slot ? `[data-slot=${slot}]` : ""}${label ? `[aria-label="${label.slice(0, 40)}"]` : ""}${role ? `[role=${role}]` : ""}`;
		};
		// An element with utility classes only: the classes, to grep the TSX.
		const bare = (el: Element) => {
			const s = name(el);
			const raw = typeof el.className === "string" ? el.className.trim() : "";
			return /[.#[]/.test(s) || !raw
				? s
				: `${s}{${raw.split(/\s+/).slice(0, 6).join(" ")}}`;
		};
		const path = (el: Element) => {
			const parts = [bare(el)];
			let depth = 0;
			for (
				let n = up(el);
				n && n !== document.body && parts.length < 4 && depth < 16;
				n = up(n), depth++
			) {
				const s = name(n);
				if (/[.#[]/.test(s) && !SHELL.test(s.replace(/\..*$/, "")))
					parts.unshift(s);
			}
			return parts.join(" > ");
		};
		const text = (el: Element) =>
			(el.getAttribute("aria-label") || el.textContent || "")
				.trim()
				.replace(/\s+/g, " ")
				.slice(0, 60);
		const all: Element[] = [];
		const walk = (root: ParentNode) => {
			for (const el of root.querySelectorAll("*")) {
				all.push(el);
				if (el.shadowRoot) walk(el.shadowRoot);
			}
		};
		walk(document.body);
		const ionScrollers = new Map<Element, Element>();
		for (const el of all) {
			const get = (
				el as Element & { getScrollElement?: () => Promise<HTMLElement> }
			).getScrollElement;
			if (el.tagName !== "ION-CONTENT" || typeof get !== "function") continue;
			try {
				ionScrollers.set(await get.call(el), el);
			} catch {}
		}
		const vw = document.documentElement.clientWidth;
		const out: Off[] = [];
		const add = (o: Off) => {
			if (!out.some((x) => x.kind === o.kind && x.selector === o.selector))
				out.push(o);
		};
		for (const el of [document.documentElement, document.body])
			if (el.scrollWidth > el.clientWidth + 1)
				add({
					kind: "page",
					selector: el.tagName.toLowerCase(),
					text: "",
					scrollWidth: el.scrollWidth,
					clientWidth: el.clientWidth,
				});
		const shown = (el: Element) => {
			if (within(el, SKIP)) return false;
			const v = (
				el as Element & { checkVisibility?: (o: object) => boolean }
			).checkVisibility?.({
				checkOpacity: true,
				checkVisibilityCSS: true,
			});
			return v !== false;
		};
		const clipEdge = (p: Element) =>
			p.getBoundingClientRect().left + p.clientLeft + p.clientWidth;
		const perBox = new Map<Element | null, number>();
		const lifted = new Set<Element>();
		for (const el of all) {
			if (el === document.body || !shown(el)) continue;
			const cs = getComputedStyle(el);
			const [ox, oy] = [cs.overflowX, cs.overflowY];
			const [sw, cw] = [el.scrollWidth, el.clientWidth];
			if (cw > 0 && sw > cw + 1 && ox !== "visible") {
				const scrolls = /auto|scroll/.test(ox);
				const vertical =
					/auto|scroll/.test(oy) && el.scrollHeight > el.clientHeight + 1;
				const overlay = within(el, OVERLAY);
				const host = ionScrollers.get(el);
				const kind =
					overlay && (host || el === overlay || scrolls || vertical)
						? "overlay"
						: host || vertical
							? "scroller"
							: scrolls
								? "scrollable"
								: null;
				if (kind && !within(el, ALLOW))
					add({
						kind,
						selector: host ? `${path(host)} >>> ${name(el)}` : path(el),
						text: text(host ?? el),
						scrollWidth: sw,
						clientWidth: cw,
					});
			}
			const r = el.getBoundingClientRect();
			if (r.width < 2 || r.height < 2) continue;
			const ownText = [...el.childNodes].some(
				(n) => n.nodeType === 3 && (n.textContent ?? "").trim(),
			);
			if (!ownText && !el.matches(HAS_BOX) && !el.matches(ACTION)) continue;
			let right = r.right;
			if (ownText && !el.matches(HAS_BOX)) {
				right = -Infinity;
				const range = document.createRange();
				for (const n of el.childNodes) {
					if (n.nodeType !== 3 || !(n.textContent ?? "").trim()) continue;
					range.selectNodeContents(n);
					right = Math.max(right, range.getBoundingClientRect().right);
				}
			} else if (!el.matches(HAS_BOX))
				right -=
					Number.parseFloat(cs.paddingRight) +
					Number.parseFloat(cs.borderRightWidth);
			let [moved, fixed] = [false, false];
			let clip: Element | null = null;
			let edge = vw;
			let skip = false;
			for (let n: Element | null = el; n; n = up(n)) {
				const s = n === el ? cs : getComputedStyle(n);
				if (s.transform !== "none" || s.translate !== "none") moved = true;
				if (
					s.overflowX !== "visible" &&
					(n !== el || (ownText && !el.matches(HAS_BOX)))
				) {
					const e = clipEdge(n);
					if (right > e + 1) {
						if (
							s.textOverflow === "ellipsis" ||
							(s.webkitLineClamp && s.webkitLineClamp !== "none") ||
							n.matches(ALLOW) ||
							n.scrollLeft > 0
						)
							skip = true;
						[clip, edge] = [n, e];
						break;
					}
				}
				if (s.position === "fixed") {
					fixed = true;
					break;
				}
			}
			if (skip || within(el, ALLOW)) continue;
			if (!clip && right <= vw + 1) continue;
			if (r.left >= edge - 1 && (moved || fixed)) continue;
			let top = el;
			for (
				let p = clip === el ? null : up(top);
				p &&
				p !== clip &&
				p !== document.body &&
				p !== document.documentElement &&
				p.getBoundingClientRect().right > edge + 1;
				p = up(p)
			)
				top = p;
			if (lifted.has(top)) continue;
			lifted.add(top);
			const kind = !clip
				? "offscreen"
				: /auto|scroll/.test(getComputedStyle(clip).overflowX)
					? "pushed"
					: "clipped";
			const n = perBox.get(clip) ?? 0;
			perBox.set(clip, n + 1);
			if (n >= (kind === "pushed" ? 1 : 4)) continue;
			const tr = top.getBoundingClientRect();
			add({
				kind,
				selector: path(top),
				text: text(el),
				scrollWidth: top.scrollWidth,
				clientWidth: top.clientWidth,
				right: Math.round(top === el ? right : tr.right),
				edge: Math.round(edge),
				...(clip ? { by: clip === el ? "its own box" : path(clip) } : {}),
			});
		}
		return out as OverflowOffender[];
	}, allow);
}
