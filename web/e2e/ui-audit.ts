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
	selector = ":is([role=dialog],[role=alertdialog],[role=menu],ion-modal) :is(.d-btn,.btn,.m-btn,[data-slot=button]):not([data-variant=link])",
) => runColorAudit<string[]>(page, { mode: "flat", selector });
export const pageLuminance = (page: Page, at?: { x: number; y: number }) =>
	runColorAudit<number>(page, { mode: "lum", at });

export async function settled(page: Page) {
	let [last, stable] = [-1, Date.now()];
	const end = Date.now() + 10_000;
	while (Date.now() < end) {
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
		const walk = document.createTreeWalker(el, NodeFilter.SHOW_TEXT, {
			acceptNode: (n) =>
				n.textContent?.trim()
					? NodeFilter.FILTER_ACCEPT
					: NodeFilter.FILTER_SKIP,
		});
		const text = walk.nextNode();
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

export const untitledIconControls = (page: Page) =>
	page.evaluate(() => {
		const out: string[] = [];
		const hasText = (el: Element) => {
			const walk = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
			for (let n = walk.nextNode(); n; n = walk.nextNode()) {
				if (!(n.textContent ?? "").trim()) continue;
				const r = n.parentElement?.closest(".sr-only")
					? null
					: n.parentElement?.getBoundingClientRect();
				if (r && r.width > 2 && r.height > 2) return true;
			}
			return !!el.querySelector("img[alt]:not([alt=''])");
		};
		for (const el of document.querySelectorAll(
			"button,a[href],[role=button],[role=link],[role=tab],[role=menuitem],summary",
		)) {
			const r = el.getBoundingClientRect();
			const shown =
				r.width >= 2 &&
				r.height >= 2 &&
				r.bottom >= 0 &&
				r.right >= 0 &&
				r.top <= innerHeight &&
				r.left <= innerWidth &&
				!el.closest("[aria-hidden=true],[inert]") &&
				getComputedStyle(el).visibility !== "hidden";
			if (
				!shown ||
				hasText(el) ||
				(
					el.getAttribute("title") || el.parentElement?.getAttribute("title")
				)?.trim()
			)
				continue;
			const cls =
				typeof el.className === "string"
					? el.className.trim().split(/\s+/).slice(0, 2).join(".")
					: "";
			out.push(
				`${el.tagName.toLowerCase()}${cls ? `.${cls}` : ""} "${el.getAttribute("aria-label") ?? ""}"`,
			);
		}
		return out;
	});

export const untitledRelativeTimes = (page: Page) =>
	page.evaluate(() => {
		const [REL, DATE, out] = [
			/^(now|\d+s ago|\d+ min ago|\d+ h ago|yesterday|\d+[smhd]( ago)?)$/,
			/\d{1,2}:\d{2}|\d{4}/,
			[] as string[],
		];
		const check = (el: Element, text: string) => {
			const r = el.getBoundingClientRect();
			if (
				r.width < 2 ||
				r.height < 2 ||
				r.bottom < 0 ||
				r.top > innerHeight ||
				el.closest("[aria-hidden=true],[inert]")
			)
				return;
			const t =
				el.getAttribute("title") || el.parentElement?.getAttribute("title");
			if (!t || !DATE.test(t))
				out.push(`${el.tagName.toLowerCase()}.${el.className} "${text}"`);
		};
		for (const el of document.querySelectorAll("time"))
			check(el, (el.textContent ?? "").trim());
		const walk = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
		for (let n = walk.nextNode(); n; n = walk.nextNode()) {
			const p = n.parentElement;
			if (
				!p ||
				p.closest(
					"time,textarea,input,pre,code,.transcript,button,option,select,[role=radio],[role=tab]",
				)
			)
				continue;
			const text = (p.textContent ?? "").trim();
			if (REL.test(text)) check(p, text);
		}
		return [...new Set(out)];
	});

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

export const siblingAlignmentFailures = (
	page: Page,
	containers: string[],
	opts: { tolerance?: number; sameHeight?: boolean } = {},
) =>
	page.evaluate(
		({ containers, tolerance, sameHeight }) => {
			const INTER = new Set(["BUTTON", "INPUT", "SELECT"]);
			const desc = (el: Element) => {
				const cls =
					typeof el.className === "string"
						? `.${el.className.trim().split(/\s+/).slice(0, 2).join(".")}`
						: "";
				const txt = (el.getAttribute("aria-label") || el.textContent || "")
					.trim()
					.replace(/\s+/g, " ")
					.slice(0, 24);
				return `${el.tagName.toLowerCase()}${cls === "." ? "" : cls}${txt ? ` "${txt}"` : ""}`;
			};
			const vis = (el: Element) => {
				if (el.closest("[aria-hidden=true],[inert],.ion-page-hidden"))
					return false;
				const [r, s] = [el.getBoundingClientRect(), getComputedStyle(el)];
				return (
					r.width >= 2 &&
					r.height >= 2 &&
					s.visibility !== "hidden" &&
					s.display !== "none"
				);
			};
			const out: string[] = [];
			for (const sel of containers) {
				for (const box of document.querySelectorAll(sel)) {
					if (!vis(box)) continue;
					const kids = [...box.children]
						.filter(vis)
						.map((el) => ({ el, r: el.getBoundingClientRect() }));
					if (kids.length < 2) continue;
					const rows: Array<typeof kids> = [];
					for (const item of kids) {
						const row = rows.find(
							(g) =>
								Math.min(g[0]!.r.bottom, item.r.bottom) -
									Math.max(g[0]!.r.top, item.r.top) >
								2,
						);
						if (row) row.push(item);
						else rows.push([item]);
					}
					for (const row of rows) {
						if (row.length < 2) continue;
						const [base, ...rest] = row;
						const mid = base!.r.top + base!.r.height / 2;
						for (const item of rest) {
							const diff = Math.abs(item.r.top + item.r.height / 2 - mid);
							if (diff > tolerance)
								out.push(
									`${sel}: midpoint drift ${diff.toFixed(1)}px (${desc(base!.el)} vs ${desc(item.el)})`,
								);
							if (
								sameHeight &&
								INTER.has(base!.el.tagName) &&
								INTER.has(item.el.tagName) &&
								Math.abs(item.r.height - base!.r.height) > tolerance
							)
								out.push(
									`${sel}: height mismatch ${base!.r.height.toFixed(1)}px vs ${item.r.height.toFixed(1)}px (${desc(base!.el)} vs ${desc(item.el)})`,
								);
						}
					}
				}
			}
			return out;
		},
		{
			containers,
			tolerance: opts.tolerance ?? 1.5,
			sameHeight: opts.sameHeight ?? false,
		},
	);

export const columnAlignmentFailures = (
	page: Page,
	selector: string,
	edge: "left" | "right" | "top" = "left",
	tolerance = 1.5,
) =>
	page.evaluate(
		({ selector, edge, tolerance }) => {
			const els = [...document.querySelectorAll(selector)].filter((el) => {
				if (el.closest("[aria-hidden=true],[inert],.ion-page-hidden"))
					return false;
				const r = el.getBoundingClientRect();
				return r.width >= 2 && r.height >= 2;
			});
			if (els.length < 2) return [];
			const ref = els[0]!.getBoundingClientRect()[edge];
			return els.slice(1).flatMap((el) => {
				const v = el.getBoundingClientRect()[edge];
				return Math.abs(v - ref) > tolerance
					? [
							`${selector} ${edge}: ${v.toFixed(1)}px vs ${ref.toFixed(1)}px ("${(el.textContent ?? "").trim().slice(0, 28)}")`,
						]
					: [];
			});
		},
		{ selector, edge, tolerance },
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
