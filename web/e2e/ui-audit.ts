import { expect, type Locator, type Page } from "@playwright/test";

export async function cursorOffenders(page: Page): Promise<string[]> {
	return page.evaluate(() => {
		const ROLES =
			"button,a[href],summary,select,[role=button],[role=link],[role=tab],[role=menuitem],[role=menuitemcheckbox],[role=menuitemradio],[role=option],[role=radio],[role=checkbox],[role=switch],[role=treeitem],[data-clickable],input[type=checkbox],input[type=radio],ion-button,ion-back-button,ion-item.ion-activatable,ion-segment-button,ion-toggle";
		const IGNORE =
			"[role=dialog],[role=alertdialog],[role=presentation],[role=none],[role=group],[role=region],[role=log],[role=listbox],[role=menu],[role=tablist],[role=radiogroup],[role=toolbar],form,ion-backdrop,ion-content,ion-modal,ion-app,.modal-backdrop,[data-backdrop],[data-cursor-ignore]";
		const [out, seen] = [[] as string[], new Set<Element>()];
		const reactClick = (el: Element) => {
			if (el.tagName.startsWith("ION-"))
				return el.classList.contains("ion-activatable");
			for (const k of Object.keys(el)) {
				if (!k.startsWith("__reactProps$")) continue;
				const p = (el as unknown as Record<string, Record<string, unknown>>)[k];
				return !!(p && typeof p.onClick === "function");
			}
			return false;
		};
		const visible = (el: Element) => {
			const r = el.getBoundingClientRect();
			if (
				r.width < 2 ||
				r.height < 2 ||
				r.bottom < 0 ||
				r.right < 0 ||
				r.top > innerHeight ||
				r.left > innerWidth ||
				el.closest("[aria-hidden=true],[inert],.ion-page-hidden")
			)
				return false;
			const s = getComputedStyle(el);
			if (s.visibility === "hidden" || s.pointerEvents === "none") return false;
			const hit = document.elementFromPoint(
				Math.min(innerWidth - 1, Math.max(0, r.left + r.width / 2)),
				Math.min(innerHeight - 1, Math.max(0, r.top + r.height / 2)),
			);
			return !!hit && (el.contains(hit) || hit.contains(el) || hit === el);
		};
		const check = (el: Element) => {
			if (seen.has(el)) return;
			seen.add(el);
			if (el.matches(IGNORE) || !visible(el)) return;
			const nat = el.shadowRoot?.querySelector(
				".item-native, .button-native, .segment-button-native, [part=native]",
			);
			const cur = getComputedStyle(nat ?? el).cursor;
			const dis =
				(el as HTMLButtonElement).disabled === true ||
				el.hasAttribute("disabled") ||
				el.getAttribute("aria-disabled") === "true" ||
				!!el.closest("fieldset:disabled");
			const want = dis ? "not-allowed" : "pointer";
			if (
				cur === want ||
				(want === "not-allowed" && cur === "default") ||
				(want === "pointer" && cur === "zoom-in")
			)
				return;
			const cls =
				typeof el.className === "string"
					? `.${el.className.trim().split(/\s+/).slice(0, 3).join(".")}`
					: "";
			const lbl =
				el.getAttribute("aria-label") ||
				(el.textContent ?? "").trim().replace(/\s+/g, " ").slice(0, 30);
			out.push(
				`${el.tagName.toLowerCase()}${cls === "." ? "" : cls} "${lbl}": cursor ${cur}, want ${want}`,
			);
		};
		for (const el of document.querySelectorAll(ROLES)) check(el);
		for (const el of document.querySelectorAll("*"))
			if (reactClick(el)) check(el);
		return out;
	});
}

export async function expectPointerCursors(page: Page, where: string) {
	expect(await cursorOffenders(page), `cursors on ${where}`).toEqual([]);
}

export async function expectBarInside(
	bar: Locator,
	what: string,
	insets: { top?: number; bottom?: number } = {},
) {
	await expect(bar, what).toBeVisible();
	const r = await bar.evaluate((el, ins) => {
		const [box, vw, vh, errs] = [
			el.getBoundingClientRect(),
			document.documentElement.clientWidth,
			innerHeight,
			[] as string[],
		];
		if (box.left < -0.5 || box.right > vw + 0.5)
			errs.push(`horizontally outside viewport (${box.left}..${box.right})`);
		if (box.top < -0.5 || box.bottom > vh + 0.5)
			errs.push(`vertically outside viewport (${box.top}..${box.bottom})`);
		for (const c of el.querySelectorAll<HTMLElement>("*")) {
			const [cr, s] = [c.getBoundingClientRect(), getComputedStyle(c)];
			if (
				cr.width < 1 ||
				cr.height < 1 ||
				s.visibility === "hidden" ||
				s.display === "none" ||
				c.closest("textarea,input")
			)
				continue;
			const name = `${c.tagName.toLowerCase()}.${String(c.className).split(" ")[0]}`;
			if (cr.right > box.right + 1 || cr.left < box.left - 1)
				errs.push(`${name} spills sideways (${cr.left}..${cr.right})`);
			if (cr.right > vw + 0.5) errs.push(`${name} clipped at right edge`);
			if (cr.bottom > vh - (ins.bottom ?? 0) + 0.5 && !c.children.length)
				errs.push(`${name} under bottom inset`);
			if (cr.top < (ins.top ?? 0) - 0.5 && !c.children.length)
				errs.push(`${name} under top inset`);
			const txt = [...c.childNodes].some(
				(n) => n.nodeType === 3 && (n.textContent ?? "").trim(),
			);
			if (txt && c.scrollWidth > c.clientWidth + 1 && s.overflow !== "visible")
				errs.push(`${name} truncates "${c.textContent?.trim()}"`);
		}
		return errs;
	}, insets);
	expect(r, `${what} fits`).toEqual([]);
}

type ColorArgs = {
	mode: "contrast" | "flat" | "lum";
	selector?: string;
	min?: number;
	at?: { x: number; y: number };
};

async function runColorAudit<T>(page: Page, args: ColorArgs): Promise<T> {
	return page.evaluate((a) => {
		const cv = document.createElement("canvas");
		cv.width = cv.height = 1;
		const cx = cv.getContext("2d", { willReadFrequently: true })!;
		type RGBA = [number, number, number, number];
		const rgba = (c: string): RGBA => {
			cx.clearRect(0, 0, 1, 1);
			cx.fillStyle = "#000";
			cx.fillStyle = c;
			cx.fillRect(0, 0, 1, 1);
			const d = cx.getImageData(0, 0, 1, 1).data;
			return [d[0]!, d[1]!, d[2]!, d[3]! / 255];
		};
		const over = (t: RGBA, u: number[]) =>
			[0, 1, 2].map((i) => t[i]! * t[3] + u[i]! * (1 - t[3]));
		const lum = (c: number[]) => {
			const f = (v: number) => {
				const s = v / 255;
				return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
			};
			return 0.2126 * f(c[0]!) + 0.7152 * f(c[1]!) + 0.0722 * f(c[2]!);
		};
		const ratioOf = (c1: number[], c2: number[]) => {
			const [x, y] = [lum(c1), lum(c2)].sort((p, q) => q - p);
			return (x! + 0.05) / (y! + 0.05);
		};
		const paint = (
			from: Element | null,
			opts: { imgGuard?: boolean; bodyBase?: boolean; slots?: boolean },
		): number[] | null => {
			const stack: RGBA[] = [];
			for (let n: Node | null = from; n; ) {
				if (n instanceof Element) {
					const inner = n.shadowRoot?.querySelector(
						"[part=content], .modal-wrapper, .popover-content",
					);
					const s = getComputedStyle(inner ?? n);
					if (
						opts.imgGuard &&
						s.backgroundImage !== "none" &&
						!/gradient/.test(s.backgroundImage)
					)
						return null;
					const c = rgba(s.backgroundColor);
					if (c[3] > 0) stack.push(c);
					if (c[3] >= 1) break;
				}
				n = opts.slots
					? ((n as Element).assignedSlot ??
						n.parentNode ??
						((n as ShadowRoot).host || null))
					: (n as Element).parentElement;
				if (n instanceof ShadowRoot) n = n.host;
			}
			const root = opts.bodyBase
				? rgba(getComputedStyle(document.body).backgroundColor)
				: ([0, 0, 0, 0] as RGBA);
			let base = root[3] > 0 ? [root[0], root[1], root[2]] : [255, 255, 255];
			for (let i = stack.length - 1; i >= 0; i--) base = over(stack[i]!, base);
			return base;
		};
		if (a.mode === "lum") {
			const [x, y] = [a.at?.x ?? innerWidth / 2, a.at?.y ?? innerHeight / 2];
			let el: Element | null = document.elementFromPoint(x, y);
			while (el?.shadowRoot) {
				const inner = el.shadowRoot.elementFromPoint(x, y);
				if (!inner || inner === el) break;
				el = inner;
			}
			return lum(paint(el, { slots: true })!) as unknown;
		}
		const out: string[] = [];
		if (a.mode === "flat") {
			for (const el of document.querySelectorAll(a.selector!)) {
				const r = el.getBoundingClientRect();
				if (
					r.width < 2 ||
					r.height < 2 ||
					el.closest("[aria-hidden=true],[inert]") ||
					!(el.textContent ?? "").trim()
				)
					continue;
				const surf = paint(el.parentElement, {})!;
				const rat = ratioOf(paint(el, {})!, surf);
				if (rat < 1.05)
					out.push(
						`"${(el.textContent ?? "").trim().slice(0, 30)}" fill ${rat.toFixed(3)}:1 against rgb(${surf.map(Math.round).join(",")})`,
					);
			}
			return out as unknown;
		}
		const min = a.min ?? 4.5;
		for (const el of document.querySelectorAll(a.selector!)) {
			const r = el.getBoundingClientRect();
			if (r.width < 1 || r.height < 1 || r.top > innerHeight || r.bottom < 0)
				continue;
			if (
				![...el.childNodes].some(
					(n) => n.nodeType === 3 && (n.textContent ?? "").trim(),
				)
			)
				continue;
			const hit = document.elementFromPoint(
				Math.min(
					innerWidth - 1,
					Math.max(0, r.left + Math.min(r.width / 2, 8)),
				),
				Math.min(innerHeight - 1, Math.max(0, r.top + r.height / 2)),
			);
			if (hit && !el.contains(hit) && !hit.contains(el)) continue;
			const txt = (el.textContent ?? "").trim();
			if (
				/^[·•|]$/.test(txt) ||
				el.closest(
					".sr-only,svg,[data-skip-contrast],[aria-hidden=true],[disabled],[aria-disabled=true]",
				)
			)
				continue;
			const s = getComputedStyle(el);
			if (s.visibility === "hidden" || Number(s.opacity) < 0.99) continue;
			const bg = paint(el, { imgGuard: true, bodyBase: true });
			if (!bg) continue;
			const [rat, sz] = [
				ratioOf(over(rgba(s.color), bg), bg),
				Number.parseFloat(s.fontSize),
			];
			const need =
				sz >= 24 || (sz >= 18.66 && Number(s.fontWeight) >= 700)
					? Math.min(min, 3)
					: min;
			if (rat + 0.01 < need)
				out.push(
					`"${txt.slice(0, 30)}" ${rat.toFixed(2)}:1 (${s.color} on rgb(${bg.map(Math.round).join(",")}))`,
				);
		}
		return out as unknown;
	}, args) as Promise<T>;
}

export const contrastFailures = (page: Page, selector: string, min = 4.5) =>
	runColorAudit<string[]>(page, { mode: "contrast", selector, min });
export const flatButtons = (
	page: Page,
	selector = ":is([role=dialog],[role=alertdialog],[role=menu],ion-modal) :is(.ds-btn,.btn,.m-btn,[data-slot=button]):not([data-variant=link])",
) => runColorAudit<string[]>(page, { mode: "flat", selector });
export const pageLuminance = (page: Page, at?: { x: number; y: number }) =>
	runColorAudit<number>(page, { mode: "lum", at });

export async function settled(page: Page) {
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

export const baselineY = (loc: Locator) =>
	loc.evaluate((el) => {
		const text = document
			.createTreeWalker(el, NodeFilter.SHOW_TEXT, {
				acceptNode: (n) =>
					n.textContent?.trim()
						? NodeFilter.FILTER_ACCEPT
						: NodeFilter.FILTER_SKIP,
			})
			.nextNode();
		if (!text?.parentNode) throw new Error("no text");
		const [wrap, probe] = [
			document.createElement("span"),
			document.createElement("span"),
		];
		probe.style.cssText =
			"display:inline-block;width:0;height:0;vertical-align:baseline";
		text.parentNode.insertBefore(wrap, text);
		wrap.append(probe, text);
		const y = probe.getBoundingClientRect().top;
		wrap.replaceWith(text);
		return y;
	});

export async function midY(loc: Locator): Promise<number> {
	await loc.waitFor({ state: "visible" });
	const b = await loc.boundingBox();
	if (!b) throw new Error("no box");
	return b.y + b.height / 2;
}

export const animationsDone = (page: Page) =>
	page.waitForFunction(() =>
		document
			.getAnimations()
			.every(
				(a) =>
					a.playState !== "running" ||
					a.effect?.getComputedTiming().endTime === Infinity,
			),
	);

export async function setInsets(
	page: Page,
	ins: {
		top?: number;
		bottom?: number;
		left?: number;
		right?: number;
		fontSize?: number;
	},
	installHint = false,
) {
	await page.addInitScript(
		({ i, hint }) => {
			const apply = () => {
				const r = document.documentElement?.style;
				if (!r) return;
				if (i.fontSize) r.setProperty("font-size", `${i.fontSize}px`);
				for (const [k, v] of [
					["--sat", i.top],
					["--sab", i.bottom],
					["--sal", i.left],
					["--sar", i.right],
				] as const)
					if (v !== undefined) r.setProperty(k, `${v}px`);
			};
			apply();
			document.addEventListener("DOMContentLoaded", apply);
			if (hint)
				try {
					localStorage.setItem("pulsar.installHint", "1");
				} catch {}
		},
		{ i: ins, hint: installHint },
	);
}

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
	page: Page,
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
			// (b) and (c): boxes whose content is wider than they are.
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
			// (d): content cut by a container or pushed past the right edge.
			const r = el.getBoundingClientRect();
			if (r.width < 2 || r.height < 2) continue;
			const ownText = [...el.childNodes].some(
				(n) => n.nodeType === 3 && (n.textContent ?? "").trim(),
			);
			if (!ownText && !el.matches(HAS_BOX) && !el.matches(ACTION)) continue;
			// What counts is the content, not the padding of the box: the ink of
			// the element's own text (it can be wider than the box), or the
			// content box of a control.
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
				// A box can cut its own text (not a form control: its box is its
				// content).
				if (
					s.overflowX !== "visible" &&
					(n !== el || (ownText && !el.matches(HAS_BOX)))
				) {
					const e = clipEdge(n);
					if (right > e + 1) {
						// Text cut with an ellipsis or a line clamp is a design choice.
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
			// Off-screen on purpose: moved there with a transform, or a fixed
			// layer that starts past the edge.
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
			// One example is enough for a box that scrolls: the box is reported.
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

export const formatOverflow = (o: OverflowOffender) =>
	o.right === undefined
		? `${o.kind}: ${o.selector} "${o.text}" content ${o.scrollWidth} > box ${o.clientWidth}`
		: `${o.kind}: ${o.selector} "${o.text}" right ${o.right} > edge ${o.edge}${o.by ? ` of ${o.by}` : ""}`;

export async function expectNoSidewaysOverflow(page: Page, where: string) {
	expect(
		(await horizontalOverflow(page)).map(formatOverflow),
		`horizontal overflow on ${where}`,
	).toEqual([]);
}
