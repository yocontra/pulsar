import type { Page } from "@playwright/test";
import { expectIonicStyledUnderCsp } from "./csp-phone.ts";
import { agentId, expect, ready, test } from "./fixtures.ts";
import { setInsets } from "./ui-audit.ts";

type ScrollerHost = { getScrollElement(): Promise<HTMLElement> };
const tab = (page: Page, id: string) => page.getByTestId(`tab-${id}`);
const topContent = (page: Page) =>
	page.locator("ion-nav > .ion-page:last-child ion-content");
const scrollTop = (page: Page, y?: number) =>
	topContent(page).evaluate(async (c, v) => {
		const el = await (c as unknown as ScrollerHost).getScrollElement();
		if (v !== undefined) el.scrollTop = v;
		return el.scrollTop;
	}, y);

function barMetrics(page: Page) {
	return page.evaluate(() => {
		const q = (s: string) => document.querySelector(s) as HTMLElement;
		const b = (
			q('[data-testid="tabbar"] .k-toolbar-pane') ??
			q('[data-testid="tabbar"] > div:last-child')
		).getBoundingClientRect();
		const links = [
			...document.querySelectorAll('[data-testid="tabbar"] .k-link'),
		].map((e) => e.getBoundingClientRect());
		return {
			height: b.height,
			bottom: innerHeight - b.bottom,
			label: Number.parseFloat(
				getComputedStyle(
					q('[data-testid="tab-agents"] .k-tabbar-link-icon + span'),
				).fontSize,
			),
			minHit: Math.min(...links.flatMap((l) => [l.width, l.height])),
		};
	});
}

test("platform styling, metrics, tab scroll/history, back button, pushed hide, and status clearance", async ({
	page,
	request,
}, info) => {
	const md = info.project.name === "android";
	await setInsets(page, { top: 47, bottom: md ? 24 : 34, fontSize: 17 });
	await ready(page);
	await expect(page.locator("html")).toHaveClass(md ? /\bmd\b/ : /\bios\b/);
	await expect(page.locator("html")).toHaveClass(
		md ? /\bk-material\b/ : /\bk-ios\b/,
	);
	await expectIonicStyledUnderCsp(page);
	const m = await barMetrics(page);
	if (md) expect([m.height, m.bottom, m.label]).toEqual([80, 24, 12]);
	else expect(m.height).toBeGreaterThanOrEqual(56);
	expect(m.minHit).toBeGreaterThanOrEqual(44);
	await page.evaluate(() =>
		document.documentElement.style.setProperty("font-size", "23px"),
	);
	expect(await barMetrics(page)).toEqual(m);
	await page.evaluate(() =>
		document.documentElement.style.setProperty("font-size", "17px"),
	);

	const n = await page.evaluate(
		async () =>
			(
				(await (
					await fetch("/api/v1/attention", { headers: { "X-Pulsar": "1" } })
				).json()) as { items: unknown[] }
			).items.length,
	);
	await expect(tab(page, "needs")).toHaveAttribute(
		"aria-label",
		n > 0 ? `Needs You, ${n}` : "Needs You",
	);
	const top = page.locator("ion-nav > .ion-page:last-child");
	await expect(top.locator("ion-title")).toHaveCount(0);
	const rowMetrics = await top.locator(".p-tab-row").evaluate((r) => ({
		top: r.getBoundingClientRect().top,
		height: r.getBoundingClientRect().height,
	}));
	expect(rowMetrics.top).toBeGreaterThanOrEqual(47);
	expect(rowMetrics.height).toBeLessThanOrEqual(64);

	const len = await page.evaluate(() => history.length);
	await scrollTop(page, 300);
	await tab(page, "needs").click();
	await tab(page, "settings").click();
	await tab(page, "settings").click();
	expect(await page.evaluate(() => history.length)).toBe(len + 1);
	await tab(page, "agents").click();
	await expect.poll(() => scrollTop(page)).toBe(300);

	await page.evaluate(
		(a) => {
			history.pushState({ depth: 1 }, "", `#/a/${encodeURIComponent(a)}`);
			dispatchEvent(new PopStateEvent("popstate", { state: { depth: 1 } }));
		},
		await agentId(request, "name=apparish-auth"),
	);
	await expect(page.getByTestId("tabbar")).toHaveAttribute(
		"aria-hidden",
		"true",
	);
	await page.getByRole("button", { name: "Back" }).last().tap();
	await expect(page).toHaveURL(/^http:\/\/[^/]+\/(#\/)?$/);
	await expect(page.getByTestId("tabbar")).toBeInViewport();
	await expect(page.getByTestId("tabbar")).not.toHaveAttribute(
		"aria-hidden",
		"true",
	);
	await tab(page, "agents").click();
	await expect.poll(() => scrollTop(page)).toBe(0);
});
