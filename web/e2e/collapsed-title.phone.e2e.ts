import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures.ts";

const BAR =
	".ion-page:not(.ion-page-hidden) > ion-header:not(.header-collapse-condense) ion-toolbar";

function measure(page: Page, text?: string) {
	return page.evaluate(
		([bar, txt]) => {
			const tbEl = document.querySelector<HTMLElement>(bar)!;
			const title = tbEl.querySelector<HTMLElement>("ion-title")!;
			if (txt) title.textContent = txt;
			const inner =
				title.shadowRoot?.querySelector<HTMLElement>(".toolbar-title") ?? title;
			const [tb, range] = [
				tbEl.getBoundingClientRect(),
				document.createRange(),
			];
			range.selectNodeContents(title);
			const [g, c] = [
				range.getBoundingClientRect(),
				inner.getBoundingClientRect(),
			];
			const box = {
				left: Math.max(g.left, c.left),
				right: Math.min(g.right, c.right),
				top: Math.max(g.top, c.top),
				bottom: Math.min(g.bottom, c.bottom),
			};
			const buttons = [
				...tbEl.querySelectorAll<HTMLElement>(
					"ion-buttons > *, ion-back-button",
				),
			]
				.filter((b) => b.checkVisibility())
				.map((b) => ({
					side:
						b.closest("[slot]")?.getAttribute("slot") === "end"
							? "end"
							: "start",
					...b.getBoundingClientRect().toJSON(),
				}));
			const s = getComputedStyle(inner);
			const starts = buttons.filter((b) => b.side === "start");
			const ends = buttons.filter((b) => b.side === "end");
			return {
				box,
				shown: box.right - box.left,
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
	if (m.shown >= 1)
		for (const b of m.buttons)
			expect(
				m.box.left < b.right - 0.5 &&
					b.left < m.box.right - 0.5 &&
					m.box.top < b.bottom &&
					b.top < m.box.bottom,
				what,
			).toBe(false);
}

test("collapsed title clears toolbar buttons and ellipsizes at 320 px, 23 px text", async ({
	page,
}) => {
	await page.setViewportSize({ width: 320, height: 760 });
	await page.addInitScript(() => {
		const apply = () =>
			document.documentElement?.style.setProperty("font-size", "23px");
		apply();
		document.addEventListener("DOMContentLoaded", apply);
		try {
			localStorage.setItem("pulsar.installHint", "1");
		} catch {}
	});
	await page.goto("/#/search");
	await page.locator("ion-content.p-search-page").waitFor();
	await page.evaluate(async () => {
		const c = [
			...document.querySelectorAll<
				HTMLElement & { getScrollElement(): Promise<HTMLElement> }
			>(".ion-page:not(.ion-page-hidden) ion-content"),
		].find((e) => e.checkVisibility())!;
		const el = await c.getScrollElement();
		c.appendChild(
			Object.assign(document.createElement("div"), { style: "height:2000px" }),
		);
		el.scrollTop = 240;
		el.dispatchEvent(new Event("scroll"));
	});
	await expect
		.poll(() =>
			page
				.locator(`${BAR} ion-title`)
				.first()
				.evaluate((t) => getComputedStyle(t).opacity),
		)
		.toBe("1");
	expectClear(await measure(page), "320x23");
	await page.evaluate((bar) => {
		const tb = document.querySelector(bar)!;
		const host =
			tb.querySelector(":scope > ion-buttons[slot=end]") ??
			tb.appendChild(
				Object.assign(document.createElement("ion-buttons"), { slot: "end" }),
			);
		const model =
			host.querySelector("ion-button") ??
			Object.assign(document.createElement("ion-button"), { textContent: "+" });
		for (let i = 0; i < 2; i++) host.appendChild(model.cloneNode(true));
	}, BAR);
	await page.waitForTimeout(100);
	expectClear(await measure(page), "320x23 + 2 buttons");
	const long = await measure(
		page,
		"A very long page title that cannot fit in the bar",
	);
	expectClear(long, "320x23 long title");
	if (long.free > 48) expect(long.ellipsis && long.truncated).toBe(true);
});
