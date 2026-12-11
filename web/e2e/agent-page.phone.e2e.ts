import type { Page } from "@playwright/test";
import { agentId, expect, test } from "./fixtures.ts";
import { mockPost } from "./helpers.ts";

const bar = (page: Page) => page.getByTestId("agent-bar").last();
const actions = (page: Page) => bar(page).getByTestId("agent-actions");
const git = (page: Page) =>
	actions(page).getByRole("button", { name: /^Git: / });
const find = (page: Page) =>
	actions(page).getByRole("button", { name: "Find in messages", exact: true });
const changes = (page: Page) =>
	actions(page).getByRole("button", { name: /^Changes/ });
const more = (page: Page) =>
	actions(page).getByRole("button", { name: "More" });

async function open(page: Page, id: string, width?: number) {
	if (width) {
		const vp = page.viewportSize()!;
		await page.setViewportSize({ width, height: vp.height });
	}
	await page.goto(`/#/a/${encodeURIComponent(id)}`);
	await expect(bar(page).locator("h1")).toHaveText("apparish-auth");
	await expect(changes(page)).toBeVisible();
}

async function fits(page: Page) {
	const width = page.viewportSize()!.width;
	const h1 = (await bar(page).locator("h1").boundingBox())!;
	const act = (await actions(page).boundingBox())!;
	expect(h1.x + h1.width).toBeLessThanOrEqual(act.x + 1);
	expect(act.x + act.width).toBeLessThanOrEqual(width);
}

async function shownActions(page: Page): Promise<string[]> {
	const all = [
		["Git", git(page)],
		["Find", find(page)],
		["Changes", changes(page)],
		["More", more(page)],
	] as const;
	const shown: [string, number][] = [];
	for (const [name, loc] of all) {
		const box = (await loc.isVisible()) ? await loc.boundingBox() : null;
		if (box) shown.push([name, box.x]);
	}
	return shown.sort((a, b) => a[1] - b[1]).map(([n]) => n);
}

test.describe("agent page bar", () => {
	test("header action breakpoints across 430, 401, 375, and 320 px", async ({
		page,
		request,
	}, info) => {
		const md = info.project.name === "android";
		const id = await agentId(request, "name=apparish-auth");
		await open(page, id, 430);
		await expect
			.poll(() => shownActions(page))
			.toEqual(["Git", "Find", "Changes", "More"]);
		if (md) await expect(bar(page).locator(".p-back")).toHaveClass(/is-md/);
		await expect(bar(page).locator(".p-bar-bg, .k-glass")).toHaveCount(0);
		if (!md)
			await expect(bar(page)).not.toHaveCSS(
				"background-color",
				"rgba(0, 0, 0, 0)",
			);
		await fits(page);

		await open(page, id, 401);
		await fits(page);
		await more(page).click();
		const menu401 = page.getByRole("menu");
		await expect(menu401.getByRole("menuitem", { name: "Git" })).toHaveCount(0);
		await expect(
			menu401.getByRole("menuitem", { name: "Find in Messages" }),
		).toHaveCount(0);
		await page.keyboard.press("Escape");

		await open(page, id, 375);
		await expect
			.poll(() => shownActions(page))
			.toEqual(["Git", "Changes", "More"]);
		await fits(page);
		await more(page).click();
		await page
			.getByRole("menu")
			.getByRole("menuitem", { name: "Find in Messages" })
			.click();
		await expect(
			page.getByRole("search", { name: "Find in messages" }),
		).toBeVisible();
		await page.keyboard.press("Escape");

		await open(page, id, 320);
		await expect.poll(() => shownActions(page)).toEqual(["Changes", "More"]);
		await fits(page);
		await more(page).click();
		await page.getByRole("menu").getByRole("menuitem", { name: "Git" }).click();
		await expect(page.getByRole("dialog", { name: "Git" })).toBeVisible();
	});

	test("at 375 px with iPhone text size, the name and 'Needs approval' show whole", async ({
		page,
		request,
	}) => {
		await page.addInitScript(() => {
			const set = () =>
				document.documentElement.style.setProperty("font-size", "17px");
			if (document.documentElement) set();
			else document.addEventListener("DOMContentLoaded", set);
		});
		const id = await agentId(request, "name=apparish-auth");
		await open(page, id, 375);
		await expect(bar(page).locator(".p-nav-sub .ds-status-text")).toHaveText(
			"Needs approval",
		);
		await fits(page);
		const clipped = await page.evaluate(() =>
			[".p-nav-title h1", ".p-nav-sub .ds-status-text", ".p-nav-sub"]
				.map((q) => document.querySelectorAll(q))
				.flatMap((l) => [...l].slice(-1))
				.filter((e) => e.scrollWidth > e.clientWidth + 0.5)
				.map((e) => e.className || e.tagName),
		);
		expect(clipped).toEqual([]);
	});
});

test("limit chip fits at 320 px and More items match + menu icon sizes", async ({
	page,
	request,
}) => {
	const codex = await agentId(request, "name=codex@apparish");
	await mockPost(request, "usage", {
		limits: [
			{
				machine: "studio",
				harness: "codex",
				account: "codex",
				window: "m10080",
				label: "Weekly",
				usedPercent: 88,
				reached: false,
				resetsAt: Date.now() + 2 * 86_400_000,
				at: Date.now() - 60_000,
				plan: null,
			},
		],
	});
	try {
		await page.setViewportSize({
			width: 320,
			height: page.viewportSize()!.height,
		});
		await page.goto(`/#/a/${encodeURIComponent(codex)}`);
		await expect(bar(page).locator("h1")).toHaveText("codex@apparish");
		await expect(actions(page).getByTestId("limit-chip")).toHaveText("88%");
		await fits(page);
	} finally {
		await mockPost(request, "usage", { reset: true });
	}
	await open(page, await agentId(request, "name=apparish-auth"), 320);
	await more(page).click();
	const items = page
		.getByRole("menu", { name: "apparish-auth actions" })
		.getByRole("menuitem");
	await expect(items.first()).toBeVisible();
	const sizes = await items.evaluateAll((els) =>
		els.map((el) => {
			const cs =
				el.querySelector("svg") && getComputedStyle(el.querySelector("svg")!);
			return cs ? `${cs.width}x${cs.height}` : "none";
		}),
	);
	await page.keyboard.press("Escape");
	await page.mouse.click(5, 300);
	await page
		.locator(".p-agent .m-composer")
		.last()
		.getByRole("button", { name: /^Message options/ })
		.click();
	const plus = page.getByRole("menu", { name: "Message options" });
	await expect(plus.getByRole("menuitem").first()).toBeVisible();
	const plusSize = await plus
		.getByRole("menuitem")
		.first()
		.evaluate((el) => {
			const cs = getComputedStyle(el.querySelector("svg")!);
			return `${cs.width}x${cs.height}`;
		});
	expect(sizes).toEqual(sizes.map(() => plusSize));
});

test.describe("composer dock", () => {
	test("floats above home indicator, rides up with keyboard, and keeps top bar on screen", async ({
		page,
		request,
	}, info) => {
		const id = await agentId(request, "name=apparish-auth");
		await open(page, id);
		await page.evaluate(() => {
			document.documentElement.style.setProperty("--sab", "34px");
			document.documentElement.style.setProperty("--sat", "47px");
		});
		const dock = page.locator(".p-agent .m-composer").last();
		await expect(dock).toBeVisible();
		const vh = page.viewportSize()!.height;
		expect(
			await dock.evaluate(
				(el) =>
					Number.parseFloat(getComputedStyle(el).borderTopLeftRadius) || 0,
			),
		).toBeGreaterThanOrEqual(20);
		let box = (await dock.boundingBox())!;
		expect(vh - (box.y + box.height)).toBeGreaterThanOrEqual(34);
		await page.evaluate(() =>
			document.documentElement.style.setProperty("--kb", "300px"),
		);
		await expect
			.poll(async () => {
				box = (await dock.boundingBox())!;
				return vh - (box.y + box.height);
			})
			.toBeGreaterThanOrEqual(300);
		await page.evaluate(() =>
			document.documentElement.style.setProperty("--kb", "0px"),
		);
		const field = page.locator(".p-agent .m-composer textarea").last();
		if (info.project.name === "ios") await field.tap();
		else await field.focus();
		await page.evaluate((h) => {
			const vv = window.visualViewport!;
			Object.defineProperty(vv, "height", { configurable: true, get: () => h });
			Object.defineProperty(vv, "offsetTop", {
				configurable: true,
				get: () => 220,
			});
			vv.dispatchEvent(new Event("resize"));
			vv.dispatchEvent(new Event("scroll"));
		}, vh - 300);
		const s = await page.evaluate(() => {
			const vv = window.visualViewport!;
			const bars = document.querySelectorAll<HTMLElement>(
				"[data-testid=agent-bar]",
			);
			const b = bars[bars.length - 1]!;
			const docks = document.querySelectorAll<HTMLElement>(
				".p-agent .m-composer",
			);
			return {
				titleTop:
					b.querySelector("h1")!.getBoundingClientRect().top - vv.offsetTop,
				dockBottom:
					docks[docks.length - 1]!.getBoundingClientRect().bottom -
					vv.offsetTop,
				vvHeight: vv.height,
				scrollY: window.scrollY,
			};
		});
		expect(s.titleTop).toBeGreaterThanOrEqual(47);
		expect(s.dockBottom).toBeLessThanOrEqual(vh - 300);
		expect(s.scrollY).toBe(0);
	});
});
