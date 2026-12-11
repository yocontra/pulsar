import { expect, type Locator, type Page } from "@playwright/test";

export async function cursorOffenders(page: Page): Promise<string[]> {
	return page.evaluate(() => {
		const ROLES =
			"button,a[href],summary,select,[role=button],[role=link],[role=tab],[role=menuitem],[role=menuitemcheckbox],[role=menuitemradio],[role=option],[role=radio],[role=checkbox],[role=switch],[role=treeitem],[data-clickable],input[type=checkbox],input[type=radio],ion-button,ion-back-button,ion-item.ion-activatable,ion-segment-button,ion-toggle";
		const IGNORE =
			"[role=dialog],[role=alertdialog],[role=presentation],[role=none],[role=group],[role=region],[role=log],[role=listbox],[role=menu],[role=tablist],[role=radiogroup],[role=toolbar],form,ion-backdrop,ion-content,ion-modal,ion-app,.modal-backdrop,[data-backdrop],[data-cursor-ignore]";
		const out: string[] = [];
		const seen = new Set<Element>();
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
		const desc = (el: Element) => {
			const cls =
				typeof el.className === "string"
					? `.${el.className.trim().split(/\s+/).slice(0, 3).join(".")}`
					: "";
			const label =
				el.getAttribute("aria-label") ||
				(el.textContent ?? "").trim().replace(/\s+/g, " ").slice(0, 30);
			return `${el.tagName.toLowerCase()}${cls === "." ? "" : cls} "${label}"`;
		};
		const visible = (el: Element) => {
			const r = el.getBoundingClientRect();
			if (r.width < 2 || r.height < 2 || r.bottom < 0 || r.right < 0)
				return false;
			if (r.top > innerHeight || r.left > innerWidth) return false;
			if (el.closest("[aria-hidden=true],[inert],.ion-page-hidden"))
				return false;
			const s = getComputedStyle(el);
			if (s.visibility === "hidden" || s.pointerEvents === "none") return false;
			const x = Math.min(innerWidth - 1, Math.max(0, r.left + r.width / 2));
			const y = Math.min(innerHeight - 1, Math.max(0, r.top + r.height / 2));
			const hit = document.elementFromPoint(x, y);
			return !!hit && (el.contains(hit) || hit.contains(el) || hit === el);
		};
		const disabled = (el: Element) =>
			(el as HTMLButtonElement).disabled === true ||
			el.hasAttribute("disabled") ||
			el.getAttribute("aria-disabled") === "true" ||
			!!el.closest("fieldset:disabled");
		const check = (el: Element) => {
			if (seen.has(el)) return;
			seen.add(el);
			if (el.matches(IGNORE) || !visible(el)) return;
			const native = el.shadowRoot?.querySelector(
				".item-native, .button-native, .segment-button-native, [part=native]",
			);
			const cur = getComputedStyle(native ?? el).cursor;
			const want = disabled(el) ? "not-allowed" : "pointer";
			if (cur === want || (want === "not-allowed" && cur === "default")) return;
			if (want === "pointer" && cur === "zoom-in") return;
			out.push(`${desc(el)}: cursor ${cur}, want ${want}`);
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
		const box = el.getBoundingClientRect();
		const vw = document.documentElement.clientWidth;
		const vh = innerHeight;
		const problems: string[] = [];
		if (box.left < -0.5 || box.right > vw + 0.5)
			problems.push(
				`horizontally outside the viewport (${box.left}..${box.right} of ${vw})`,
			);
		if (box.top < -0.5 || box.bottom > vh + 0.5)
			problems.push(
				`vertically outside the viewport (${box.top}..${box.bottom} of ${vh})`,
			);
		for (const c of el.querySelectorAll<HTMLElement>("*")) {
			const cr = c.getBoundingClientRect();
			if (cr.width < 1 || cr.height < 1) continue;
			const s = getComputedStyle(c);
			if (
				s.visibility === "hidden" ||
				s.display === "none" ||
				c.closest("textarea,input")
			)
				continue;
			const name = `${c.tagName.toLowerCase()}.${String(c.className).split(" ")[0]}`;
			if (cr.right > box.right + 1 || cr.left < box.left - 1)
				problems.push(`${name} spills out sideways (${cr.left}..${cr.right})`);
			if (cr.right > vw + 0.5)
				problems.push(`${name} is cut off at the right edge`);
			if (cr.bottom > vh - (ins.bottom ?? 0) + 0.5 && !c.children.length)
				problems.push(`${name} sits under the bottom inset`);
			if (cr.top < (ins.top ?? 0) - 0.5 && !c.children.length)
				problems.push(`${name} sits under the top inset`);
			const text = [...c.childNodes].some(
				(n) => n.nodeType === 3 && (n.textContent ?? "").trim(),
			);
			if (text && c.scrollWidth > c.clientWidth + 1 && s.overflow !== "visible")
				problems.push(`${name} truncates "${c.textContent?.trim()}"`);
		}
		return problems;
	}, insets);
	expect(r, `${what} fits`).toEqual([]);
}

export async function contrastFailures(
	page: Page,
	selector: string,
	min = 4.5,
): Promise<string[]> {
	return page.evaluate(
		({ selector, min }) => {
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
			const bgOf = (el: Element): number[] | null => {
				const stack: RGBA[] = [];
				for (let n: Element | null = el; n; n = n.parentElement) {
					const inner = n.shadowRoot?.querySelector(
						"[part=content], .modal-wrapper, .popover-content",
					);
					const s = getComputedStyle(inner ?? n);
					if (
						s.backgroundImage !== "none" &&
						!/gradient/.test(s.backgroundImage)
					)
						return null;
					const c = rgba(s.backgroundColor);
					if (c[3] > 0) stack.push(c);
					if (c[3] >= 1) break;
				}
				const root = rgba(getComputedStyle(document.body).backgroundColor);
				let base = root[3] > 0 ? [root[0], root[1], root[2]] : [255, 255, 255];
				for (let i = stack.length - 1; i >= 0; i--)
					base = over(stack[i]!, base);
				return base;
			};
			const out: string[] = [];
			for (const el of document.querySelectorAll(selector)) {
				const r = el.getBoundingClientRect();
				if (r.width < 1 || r.height < 1 || r.top > innerHeight || r.bottom < 0)
					continue;
				if (
					![...el.childNodes].some(
						(n) => n.nodeType === 3 && (n.textContent ?? "").trim(),
					)
				)
					continue;
				const hx = Math.min(
					innerWidth - 1,
					Math.max(0, r.left + Math.min(r.width / 2, 8)),
				);
				const hy = Math.min(innerHeight - 1, Math.max(0, r.top + r.height / 2));
				const hit = document.elementFromPoint(hx, hy);
				if (hit && !el.contains(hit) && !hit.contains(el)) continue;
				if (/^[·•|]$/.test((el.textContent ?? "").trim())) continue;
				if (
					el.closest(
						".sr-only,svg,[data-skip-contrast],[aria-hidden=true],[disabled],[aria-disabled=true]",
					)
				)
					continue;
				const s = getComputedStyle(el);
				if (s.visibility === "hidden" || Number(s.opacity) < 0.99) continue;
				const bg = bgOf(el);
				if (!bg) continue;
				const [a, b] = [lum(over(rgba(s.color), bg)), lum(bg)].sort(
					(x, y) => y - x,
				);
				const ratio = (a! + 0.05) / (b! + 0.05);
				const size = Number.parseFloat(s.fontSize);
				const need =
					size >= 24 || (size >= 18.66 && Number(s.fontWeight) >= 700)
						? Math.min(min, 3)
						: min;
				if (ratio + 0.01 < need)
					out.push(
						`"${(el.textContent ?? "").trim().slice(0, 30)}" ${ratio.toFixed(2)}:1 (${s.color} on rgb(${bg.map(Math.round).join(",")}))`,
					);
			}
			return out;
		},
		{ selector, min },
	);
}

export async function flatButtons(
	page: Page,
	selector = ":is([role=dialog],[role=alertdialog],[role=menu],ion-modal) :is(.d-btn,.btn,.m-btn,[data-slot=button]):not([data-variant=link])",
): Promise<string[]> {
	return page.evaluate((selector) => {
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
				const x = v / 255;
				return x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4;
			};
			return 0.2126 * f(c[0]!) + 0.7152 * f(c[1]!) + 0.0722 * f(c[2]!);
		};
		const painted = (from: Element | null) => {
			const stack: RGBA[] = [];
			for (let n = from; n; n = n.parentElement) {
				const inner = n.shadowRoot?.querySelector(
					"[part=content], .modal-wrapper, .popover-content",
				);
				const c = rgba(getComputedStyle(inner ?? n).backgroundColor);
				if (c[3] > 0) stack.push(c);
				if (c[3] >= 1) break;
			}
			let base = [255, 255, 255];
			for (let i = stack.length - 1; i >= 0; i--) base = over(stack[i]!, base);
			return base;
		};
		const out: string[] = [];
		for (const el of document.querySelectorAll(selector)) {
			const r = el.getBoundingClientRect();
			if (
				r.width < 2 ||
				r.height < 2 ||
				el.closest("[aria-hidden=true],[inert]")
			)
				continue;
			if (!(el.textContent ?? "").trim()) continue;
			const surface = painted(el.parentElement);
			const [a, b] = [lum(painted(el)), lum(surface)].sort((x, y) => y - x);
			const ratio = (a! + 0.05) / (b! + 0.05);
			if (ratio < 1.05)
				out.push(
					`"${(el.textContent ?? "").trim().slice(0, 30)}" fill ${ratio.toFixed(3)}:1 against its surface rgb(${surface.map(Math.round).join(",")})`,
				);
		}
		return out;
	}, selector);
}

export async function pageLuminance(
	page: Page,
	at?: { x: number; y: number },
): Promise<number> {
	return page.evaluate((at) => {
		const cv = document.createElement("canvas");
		cv.width = cv.height = 1;
		const cx = cv.getContext("2d", { willReadFrequently: true })!;
		const rgba = (c: string) => {
			cx.clearRect(0, 0, 1, 1);
			cx.fillStyle = "#000";
			cx.fillStyle = c;
			cx.fillRect(0, 0, 1, 1);
			const d = cx.getImageData(0, 0, 1, 1).data;
			return [d[0]!, d[1]!, d[2]!, d[3]! / 255] as const;
		};
		const x = at?.x ?? innerWidth / 2;
		const y = at?.y ?? innerHeight / 2;
		let el: Element | null = document.elementFromPoint(x, y);
		while (el?.shadowRoot) {
			const inner = el.shadowRoot.elementFromPoint(x, y);
			if (!inner || inner === el) break;
			el = inner;
		}
		const layers: (readonly [number, number, number, number])[] = [];
		for (let n: Node | null = el; n; ) {
			if (n instanceof Element) {
				const c = rgba(getComputedStyle(n).backgroundColor);
				if (c[3] > 0) layers.push(c);
				if (c[3] >= 1) break;
			}
			n =
				(n as Element).assignedSlot ??
				n.parentNode ??
				((n as ShadowRoot).host || null);
			if (n instanceof ShadowRoot) n = n.host;
		}
		let base = [255, 255, 255];
		for (let i = layers.length - 1; i >= 0; i--) {
			const t = layers[i]!;
			base = base.map((u, k) => t[k]! * t[3] + u * (1 - t[3]));
		}
		const f = (v: number) => {
			const s = v / 255;
			return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
		};
		return 0.2126 * f(base[0]!) + 0.7152 * f(base[1]!) + 0.0722 * f(base[2]!);
	}, at);
}

export async function settled(page: Page) {
	let last = -1;
	let stableSince = Date.now();
	const deadline = Date.now() + 10_000;
	while (Date.now() < deadline) {
		const n = await page.evaluate(
			() =>
				performance
					.getEntriesByType("resource")
					.filter((e) => !/\/api\//.test(e.name)).length,
		);
		if (n !== last) {
			last = n;
			stableSince = Date.now();
		} else if (Date.now() - stableSince >= 600) return;
		await page.waitForTimeout(100);
	}
}

export async function baselineY(loc: Locator): Promise<number> {
	return loc.evaluate((el) => {
		const walk = document.createTreeWalker(el, NodeFilter.SHOW_TEXT, {
			acceptNode: (n) =>
				n.textContent?.trim()
					? NodeFilter.FILTER_ACCEPT
					: NodeFilter.FILTER_SKIP,
		});
		const text = walk.nextNode();
		if (!text?.parentNode) throw new Error("no text");
		const wrap = document.createElement("span");
		const probe = document.createElement("span");
		probe.style.cssText =
			"display:inline-block;width:0;height:0;vertical-align:baseline";
		text.parentNode.insertBefore(wrap, text);
		wrap.append(probe, text);
		const y = probe.getBoundingClientRect().top;
		wrap.replaceWith(text);
		return y;
	});
}

export async function midY(loc: Locator): Promise<number> {
	await loc.waitFor({ state: "visible" });
	const b = await loc.boundingBox();
	if (!b) throw new Error("no box");
	return b.y + b.height / 2;
}

export async function untitledIconControls(page: Page): Promise<string[]> {
	return page.evaluate(() => {
		const shown = (el: Element) => {
			const r = el.getBoundingClientRect();
			return (
				r.width >= 2 &&
				r.height >= 2 &&
				r.bottom >= 0 &&
				r.right >= 0 &&
				r.top <= innerHeight &&
				r.left <= innerWidth &&
				!el.closest("[aria-hidden=true],[inert]") &&
				getComputedStyle(el).visibility !== "hidden"
			);
		};
		const hasText = (el: Element) => {
			const walk = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
			for (let n = walk.nextNode(); n; n = walk.nextNode()) {
				if (!(n.textContent ?? "").trim()) continue;
				const p = n.parentElement;
				if (!p || p.closest(".sr-only")) continue;
				const r = p.getBoundingClientRect();
				if (r.width > 2 && r.height > 2) return true;
			}
			return !!el.querySelector("img[alt]:not([alt=''])");
		};
		const out: string[] = [];
		for (const el of document.querySelectorAll(
			"button,a[href],[role=button],[role=link],[role=tab],[role=menuitem],summary",
		)) {
			if (!shown(el) || hasText(el)) continue;
			if (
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
}

export async function untitledRelativeTimes(page: Page): Promise<string[]> {
	return page.evaluate(() => {
		const REL =
			/^(now|\d+s ago|\d+ min ago|\d+ h ago|yesterday|\d+[smhd]( ago)?)$/;
		const DATE = /\d{1,2}:\d{2}|\d{4}/;
		const out: string[] = [];
		const check = (el: Element, text: string) => {
			const r = el.getBoundingClientRect();
			if (r.width < 2 || r.height < 2 || r.bottom < 0 || r.top > innerHeight)
				return;
			if (el.closest("[aria-hidden=true],[inert]")) return;
			const t =
				el.getAttribute("title") || el.parentElement?.getAttribute("title");
			if (t && DATE.test(t)) return;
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
}

export async function animationsDone(page: Page) {
	await page.waitForFunction(() =>
		document
			.getAnimations()
			.every(
				(a) =>
					a.playState !== "running" ||
					a.effect?.getComputedTiming().endTime === Infinity,
			),
	);
}

export async function siblingAlignmentFailures(
	page: Page,
	containers: string[],
	opts: { tolerance?: number; sameHeight?: boolean } = {},
): Promise<string[]> {
	return page.evaluate(
		({ containers, tolerance, sameHeight }) => {
			const INTERACTIVE = new Set(["BUTTON", "INPUT", "SELECT"]);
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
			const visible = (el: Element) => {
				if (el.closest("[aria-hidden=true],[inert],.ion-page-hidden"))
					return false;
				const r = el.getBoundingClientRect();
				const s = getComputedStyle(el);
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
					if (!visible(box)) continue;
					const kids = [...box.children]
						.filter(visible)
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
						const base = row[0]!;
						const baseMid = base.r.top + base.r.height / 2;
						for (const item of row.slice(1)) {
							const diff = Math.abs(item.r.top + item.r.height / 2 - baseMid);
							if (diff > tolerance)
								out.push(
									`${sel}: midpoint drift ${diff.toFixed(1)}px (${desc(base.el)} vs ${desc(item.el)})`,
								);
							if (
								sameHeight &&
								INTERACTIVE.has(base.el.tagName) &&
								INTERACTIVE.has(item.el.tagName) &&
								Math.abs(item.r.height - base.r.height) > tolerance
							)
								out.push(
									`${sel}: height mismatch ${base.r.height.toFixed(1)}px vs ${item.r.height.toFixed(1)}px (${desc(base.el)} vs ${desc(item.el)})`,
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
}

export async function columnAlignmentFailures(
	page: Page,
	selector: string,
	edge: "left" | "right" | "top" = "left",
	tolerance = 1.5,
): Promise<string[]> {
	return page.evaluate(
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
}
