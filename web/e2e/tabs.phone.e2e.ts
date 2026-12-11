import type { Page } from "@playwright/test";
import { expectIonicStyledUnderCsp } from "./csp-phone.ts";
import { agentId, expect, ready, test } from "./fixtures.ts";

type ScrollerHost = { getScrollElement(): Promise<HTMLElement> };
const tab = (page: Page, id: string) => page.getByTestId(`tab-${id}`);
const bar = (page: Page) => page.getByTestId("tabbar");
const topContent = (page: Page) =>
	page.locator("ion-nav > .ion-page:last-child ion-content");

async function phoneInsets(page: Page, md: boolean, sat = 0) {
	await page.addInitScript(
		([sab, top]) => {
			const apply = () => {
				const r = document.documentElement?.style;
				if (!r) return;
				r.setProperty("font-size", "17px");
				r.setProperty("--sab", `${sab}px`);
				if (top) r.setProperty("--sat", `${top}px`);
			};
			apply();
			document.addEventListener("DOMContentLoaded", apply);
		},
		[md ? 24 : 34, sat] as const,
	);
}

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
		const label = getComputedStyle(
			q('[data-testid="tab-agents"] .k-tabbar-link-icon + span'),
		);
		return {
			height: b.height,
			bottom: innerHeight - b.bottom,
			label: Number.parseFloat(label.fontSize),
			minHit: Math.min(...links.flatMap((l) => [l.width, l.height])),
		};
	});
}

test("platform styling, metrics, tab scroll/history, pushed hide, and status clearance", async ({
	page,
	request,
}, info) => {
	const md = info.project.name === "android";
	await phoneInsets(page, md, 47);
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
	await topContent(page).evaluate(async (c) => {
		(await (c as unknown as ScrollerHost).getScrollElement()).scrollTop = 300;
	});
	await tab(page, "needs").click();
	await tab(page, "settings").click();
	expect(await page.evaluate(() => history.length)).toBe(len + 1);
	await tab(page, "agents").click();
	await expect
		.poll(() =>
			topContent(page).evaluate(
				async (c) =>
					(await (c as unknown as ScrollerHost).getScrollElement()).scrollTop,
			),
		)
		.toBe(300);

	const id = await agentId(request, "name=apparish-auth");
	await page.evaluate((a) => {
		history.pushState({ depth: 1 }, "", `#/a/${encodeURIComponent(a)}`);
		dispatchEvent(new PopStateEvent("popstate", { state: { depth: 1 } }));
	}, id);
	await expect(bar(page)).toHaveAttribute("aria-hidden", "true");
	await page.goBack();
	await expect(bar(page)).toBeInViewport();
	await tab(page, "agents").click();
	await expect
		.poll(() =>
			topContent(page).evaluate(
				async (c) =>
					(await (c as unknown as ScrollerHost).getScrollElement()).scrollTop,
			),
		)
		.toBe(0);
});
