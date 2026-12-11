import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures.ts";

const BAR =
	".ion-page:not(.ion-page-hidden) > ion-header:not(.header-collapse-condense) ion-toolbar";

async function collapse(page: Page) {
	await page.evaluate(async () => {
		const c = [
			...document.querySelectorAll<
				HTMLElement & { getScrollElement(): Promise<HTMLElement> }
			>(".ion-page:not(.ion-page-hidden) ion-content"),
		].find((e) => e.checkVisibility())!;
		const el = await c.getScrollElement();
		const pad = document.createElement("div");
		pad.style.height = "2000px";
		c.appendChild(pad);
		el.scrollTop = 240;
		el.dispatchEvent(new Event("scroll"));
	});
	const title = page.locator(`${BAR} ion-title`).first();
	await expect
		.poll(() => title.evaluate((t) => getComputedStyle(t).opacity))
		.toBe("1");
}

function measure(page: Page, text?: string) {
	return page.evaluate(
		([bar, txt]) => {
			const toolbar = document.querySelector<HTMLElement>(bar)!;
			const title = toolbar.querySelector<HTMLElement>("ion-title")!;
			if (txt) title.textContent = txt;
			const inner =
				title.shadowRoot?.querySelector<HTMLElement>(".toolbar-title") ?? title;
			const tb = toolbar.getBoundingClientRect();
			const range = document.createRange();
			range.selectNodeContents(title);
			const glyphs = range.getBoundingClientRect();
			const clip = inner.getBoundingClientRect();
			const box = {
				left: Math.max(glyphs.left, clip.left),
				right: Math.min(glyphs.right, clip.right),
				top: Math.max(glyphs.top, clip.top),
				bottom: Math.min(glyphs.bottom, clip.bottom),
			};
			const buttons = [
				...toolbar.querySelectorAll<HTMLElement>(
					"ion-buttons > *, ion-back-button",
				),
			]
				.filter((b) => b.checkVisibility())
				.map((b) => {
					const r = b.getBoundingClientRect();
					return {
						side:
							b.closest("[slot]")?.getAttribute("slot") === "end"
								? "end"
								: "start",
						label:
							b.getAttribute("aria-label") ??
							b.textContent?.trim() ??
							b.tagName,
						left: r.left,
						right: r.right,
						top: r.top,
						bottom: r.bottom,
					};
				});
			const s = getComputedStyle(inner);
			const starts = buttons.filter((b) => b.side === "start");
			const ends = buttons.filter((b) => b.side === "end");
			return {
				box,
				shown: box.right - box.left,
				natural: glyphs.right - glyphs.left,
				free:
					(ends.length ? Math.min(...ends.map((b) => b.left)) : tb.right) -
					(starts.length ? Math.max(...starts.map((b) => b.right)) : tb.left),
				buttons,
				truncated: inner.scrollWidth > inner.clientWidth + 1,
				ellipsis: s.textOverflow === "ellipsis" && s.overflow === "hidden",
				barLeft: tb.left,
				barRight: tb.right,
			};
		},
		[BAR, text] as const,
	);
}

function expectClear(m: Awaited<ReturnType<typeof measure>>, what: string) {
	if (m.free > 48) expect(m.shown, what).toBeGreaterThan(20);
	expect(m.box.left, what).toBeGreaterThanOrEqual(m.barLeft);
	expect(m.box.right, what).toBeLessThanOrEqual(m.barRight);
	if (m.shown < 1) return;
	for (const b of m.buttons)
		expect(
			m.box.left < b.right - 0.5 &&
				b.left < m.box.right - 0.5 &&
				m.box.top < b.bottom &&
				b.top < m.box.bottom,
			what,
		).toBe(false);
}

for (const [w, px] of [
	[320, 23],
	[375, 17],
] as const) {
	test(`collapsed title clears toolbar buttons at ${w} px, ${px} px text`, async ({
		page,
	}) => {
		await page.setViewportSize({ width: w, height: 760 });
		await page.addInitScript((size) => {
			const apply = () =>
				document.documentElement?.style.setProperty("font-size", `${size}px`);
			apply();
			document.addEventListener("DOMContentLoaded", apply);
			try {
				localStorage.setItem("pulsar.installHint", "1");
			} catch {}
		}, px);
		await page.goto("/#/search");
		await page.locator("ion-content.p-search-page").waitFor();
		await collapse(page);
		expectClear(await measure(page), `${w}x${px}`);
		await page.evaluate((bar) => {
			const toolbar = document.querySelector(bar)!;
			const host =
				toolbar.querySelector(":scope > ion-buttons[slot=end]") ??
				toolbar.appendChild(
					Object.assign(document.createElement("ion-buttons"), { slot: "end" }),
				);
			const model =
				host.querySelector("ion-button") ??
				Object.assign(document.createElement("ion-button"), {
					textContent: "+",
				});
			for (let i = 0; i < 2; i++) host.appendChild(model.cloneNode(true));
		}, BAR);
		await page.waitForTimeout(100);
		expectClear(await measure(page), `${w}x${px} + 2 buttons`);
		const long = await measure(
			page,
			"A very long page title that cannot fit in the bar",
		);
		expectClear(long, `${w}x${px} long title`);
		if (long.free > 48) expect(long.ellipsis && long.truncated).toBe(true);
	});
}
