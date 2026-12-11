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
		const icon = q('[data-testid="tab-agents"] svg').getBoundingClientRect();
		const label = getComputedStyle(
			q('[data-testid="tab-agents"] .k-tabbar-link-icon + span'),
		);
		return {
			height: b.height,
			bottom: innerHeight - b.bottom,
			side: b.left,
			icon: [icon.width, icon.height],
			label: Number.parseFloat(label.fontSize),
			minHit: Math.min(...links.flatMap((l) => [l.width, l.height])),
		};
	});
}

test.describe("tabs", () => {
	test("platform styling, native bar metrics, and Needs You count", async ({
		page,
	}, info) => {
		const md = info.project.name === "android";
		await phoneInsets(page, md);
		await ready(page);
		await expect(page.locator("html")).toHaveClass(md ? /\bmd\b/ : /\bios\b/);
		await expect(page.locator("html")).toHaveClass(
			md ? /\bk-material\b/ : /\bk-ios\b/,
		);
		await expectIonicStyledUnderCsp(page);
		const m = await barMetrics(page);
		if (md) {
			expect(m.height).toBe(80);
			expect(m.bottom).toBe(24);
			expect(m.label).toBe(12);
		} else {
			expect(m.height).toBeGreaterThanOrEqual(56);
			expect(m.height).toBeLessThanOrEqual(64);
		}
		expect(m.minHit).toBeGreaterThanOrEqual(44);
		await page.evaluate(() =>
			document.documentElement.style.setProperty("font-size", "23px"),
		);
		expect(await barMetrics(page)).toEqual(m);

		const n = await page.evaluate(async () => {
			const r = await fetch("/api/v1/attention", {
				headers: { "X-Pulsar": "1" },
			});
			return ((await r.json()) as { items: unknown[] }).items.length;
		});
		await expect(tab(page, "needs")).toHaveAttribute(
			"aria-label",
			n > 0 ? `Needs You, ${n}` : "Needs You",
		);
	});

	test("switching tabs keeps scroll, pushed page hides bar, and re-tap scrolls top", async ({
		page,
		request,
	}) => {
		const id = await agentId(request, "name=apparish-auth");
		await ready(page);
		const len = await page.evaluate(() => history.length);
		await topContent(page).evaluate(async (c) => {
			(await (c as unknown as ScrollerHost).getScrollElement()).scrollTop = 300;
		});
		await tab(page, "needs").click();
		await expect(page).toHaveURL(/#\/needs$/);
		await tab(page, "settings").click();
		await expect(page).toHaveURL(/#\/settings$/);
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

		await page.evaluate((agent) => {
			history.pushState({ depth: 1 }, "", `#/a/${encodeURIComponent(agent)}`);
			dispatchEvent(new PopStateEvent("popstate", { state: { depth: 1 } }));
		}, id);
		await expect(bar(page)).toHaveAttribute("aria-hidden", "true");
		await expect(bar(page)).not.toBeInViewport();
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

	test("Agents slim search header and scrolled tab clearance under status bar", async ({
		page,
	}, info) => {
		await phoneInsets(page, info.project.name === "android", 47);
		await ready(page);
		const top = page.locator("ion-nav > .ion-page:last-child");
		await expect(top.locator("ion-title")).toHaveCount(0);
		const row = top.locator(".p-tab-row");
		await expect(row.getByLabel("Search agents and messages")).toBeVisible();
		const m = await row.evaluate((r) => ({
			rowTop: r.getBoundingClientRect().top,
			rowHeight: r.getBoundingClientRect().height,
			headerBottom: r.closest("ion-header")!.getBoundingClientRect().bottom,
		}));
		expect(m.rowTop).toBeGreaterThanOrEqual(47);
		expect(m.rowHeight).toBeLessThanOrEqual(64);
		expect(m.headerBottom).toBeLessThanOrEqual(47 + 72);

		for (const hash of ["#/", "#/settings"]) {
			await page.goto(`/${hash}`);
			await expect(bar(page)).toBeInViewport();
			const overlap = () =>
				topContent(page).evaluate(async (c) => {
					const el = await (c as unknown as ScrollerHost).getScrollElement();
					el.scrollTop = el.scrollHeight;
					await new Promise((r) =>
						requestAnimationFrame(() => requestAnimationFrame(r)),
					);
					const kids = [...c.querySelectorAll("*")].filter(
						(e) =>
							e.childElementCount === 0 &&
							(e as HTMLElement).offsetParent &&
							e.getBoundingClientRect().height > 0,
					);
					const last = Math.max(
						...kids.map((e) => e.getBoundingClientRect().bottom),
					);
					const barTop = document
						.querySelector(
							'[data-testid="tabbar"] .k-toolbar-pane, [data-testid="tabbar"]',
						)!
						.getBoundingClientRect().top;
					return last - barTop;
				});
			await expect.poll(overlap).toBeLessThanOrEqual(1);
		}
	});
});
