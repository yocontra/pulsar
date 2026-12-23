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
		n > 0 ? `Inbox, ${n}` : "Inbox",
	);
	const top = page.locator("ion-nav > .ion-page:last-child");
	await expect(top.locator("ion-title")).toHaveCount(0);
	const rowMetrics = await top.locator(".p-tab-row").evaluate((r) => ({
		top: r.getBoundingClientRect().top,
		height: r.getBoundingClientRect().height,
	}));
	expect(rowMetrics.top).toBeGreaterThanOrEqual(47);
	expect(rowMetrics.height).toBeLessThanOrEqual(64);

	const clearance = () =>
		topContent(page).evaluate(async (c) => {
			const scroll = await (c as unknown as ScrollerHost).getScrollElement();
			return Number.parseFloat(getComputedStyle(scroll).paddingBottom);
		});
	const expected = m.height + m.bottom + 8;
	await expect.poll(clearance).toBeCloseTo(expected, 0);
	await expect(top.locator(".p-home .p-list").first()).toHaveCSS(
		"padding-bottom",
		"0px",
	);
	const len = await page.evaluate(() => history.length);
	await scrollTop(page, 300);
	await tab(page, "needs").click();
	await tab(page, "settings").click();
	await expect(top.locator(".p-settings")).toBeVisible();
	await expect.poll(clearance).toBeCloseTo(expected, 0);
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

test("small phone shows the tool, machine and command on permission requests", async ({
	page,
}) => {
	await page.setViewportSize({ width: 320, height: 568 });
	await setInsets(page, { top: 20, bottom: 0, fontSize: 17 });
	await page.goto("/#/needs");
	const row = page.locator(".p-attn:has(.p-request-meta)").first();
	const meta = row.locator(".p-request-meta");
	const detail = row.locator(".p-request-detail");
	await expect(meta).toHaveText(/.+ · .+/);
	await expect(detail).not.toBeEmpty();
	// Live updates can replace the row between two reads.
	await expect(async () => {
		const a = await meta.boundingBox({ timeout: 1_000 }),
			b = await detail.boundingBox({ timeout: 1_000 });
		expect(b!.y).toBeGreaterThanOrEqual(a!.y + a!.height - 1);
		expect(b!.x + b!.width).toBeLessThanOrEqual(320);
	}).toPass({ timeout: 5_000 });
	await page.getByTestId("tab-settings").tap();
	const picker = page.getByRole("radiogroup", { name: "Appearance" });
	await expect(picker.getByRole("radio")).toHaveCount(3);
	for (const name of ["Dark", "Light", "System"]) {
		const radio = picker.getByRole("radio", { name });
		await radio.tap();
		await expect(radio).toBeChecked();
	}
});
