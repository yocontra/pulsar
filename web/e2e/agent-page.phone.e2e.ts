import type { Page } from "@playwright/test";
import { agentId, expect, test } from "./fixtures.ts";
import { mockPost } from "./helpers.ts";

const bar = (page: Page) => page.getByTestId("agent-bar").last();
const actions = (page: Page) => bar(page).getByTestId("agent-actions");
const more = (page: Page) =>
	actions(page).getByRole("button", { name: "More" });

async function open(page: Page, id: string, width?: number) {
	if (width)
		await page.setViewportSize({ width, height: page.viewportSize()!.height });
	await page.goto(`/#/a/${encodeURIComponent(id)}`);
	await expect(bar(page).locator("h1")).toHaveText("apparish-auth");
	await expect(
		actions(page).getByRole("button", { name: /^Changes/ }),
	).toBeVisible();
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
		["Git", actions(page).getByRole("button", { name: /^Git: / })],
		[
			"Find",
			actions(page).getByRole("button", {
				name: "Find in messages",
				exact: true,
			}),
		],
		["Changes", actions(page).getByRole("button", { name: /^Changes/ })],
		["More", more(page)],
	] as const;
	const shown: [string, number][] = [];
	for (const [name, loc] of all) {
		const box = (await loc.isVisible()) ? await loc.boundingBox() : null;
		if (box) shown.push([name, box.x]);
	}
	return shown.sort((a, b) => a[1] - b[1]).map(([n]) => n);
}

test("header action breakpoints, iPhone text size, limit chip, and menu icon sizing", async ({
	page,
	request,
}, info) => {
	const md = info.project.name === "android";
	await page.addInitScript(() => {
		const set = () =>
			document.documentElement.style.setProperty("font-size", "17px");
		if (document.documentElement) set();
		else document.addEventListener("DOMContentLoaded", set);
	});
	const id = await agentId(request, "name=apparish-auth");
	await open(page, id, 430);
	await expect
		.poll(() => shownActions(page))
		.toEqual(["Git", "Find", "Changes", "More"]);
	if (md) await expect(bar(page).locator(".p-back")).toHaveClass(/is-md/);
	await fits(page);

	await open(page, id, 375);
	await expect
		.poll(() => shownActions(page))
		.toEqual(["Git", "Changes", "More"]);
	await expect(bar(page).locator(".p-nav-sub .ds-status-text")).toHaveText(
		"Needs approval",
	);
	await fits(page);
	await more(page).click();
	await page
		.getByRole("menu")
		.getByRole("menuitem", { name: "Find in Messages" })
		.click();
	await expect(
		page.getByRole("search", { name: "Find in messages" }),
	).toBeVisible();

	await open(page, id, 320);
	await expect.poll(() => shownActions(page)).toEqual(["Changes", "More"]);
	await fits(page);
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
	const plusSize = await plus
		.getByRole("menuitem")
		.first()
		.evaluate((el) => {
			const cs = getComputedStyle(el.querySelector("svg")!);
			return `${cs.width}x${cs.height}`;
		});
	expect(sizes).toEqual(sizes.map(() => plusSize));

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
		await page.goto(`/#/a/${encodeURIComponent(codex)}`);
		await expect(actions(page).getByTestId("limit-chip")).toHaveText("88%");
		await fits(page);
	} finally {
		await mockPost(request, "usage", { reset: true });
	}
});

test("composer dock floats above home indicator, rides up with keyboard, and keeps top bar on screen", async ({
	page,
	request,
}, info) => {
	await open(page, await agentId(request, "name=apparish-auth"));
	await page.evaluate(() => {
		document.documentElement.style.setProperty("--sab", "34px");
		document.documentElement.style.setProperty("--sat", "47px");
	});
	const dock = page.locator(".p-agent .m-composer").last();
	const vh = page.viewportSize()!.height;
	expect(
		await dock.evaluate(
			(el) => Number.parseFloat(getComputedStyle(el).borderTopLeftRadius) || 0,
		),
	).toBeGreaterThanOrEqual(20);
	expect(
		vh - ((await dock.boundingBox())!.y + (await dock.boundingBox())!.height),
	).toBeGreaterThanOrEqual(34);
	await page.evaluate(() =>
		document.documentElement.style.setProperty("--kb", "300px"),
	);
	await expect
		.poll(
			async () =>
				vh -
				((await dock.boundingBox())!.y + (await dock.boundingBox())!.height),
		)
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
		const docks = document.querySelectorAll<HTMLElement>(
			".p-agent .m-composer",
		);
		return {
			titleTop:
				bars[bars.length - 1]!.querySelector("h1")!.getBoundingClientRect()
					.top - vv.offsetTop,
			dockBottom:
				docks[docks.length - 1]!.getBoundingClientRect().bottom - vv.offsetTop,
			scrollY: window.scrollY,
		};
	});
	expect(s.titleTop).toBeGreaterThanOrEqual(47);
	expect(s.dockBottom).toBeLessThanOrEqual(vh - 300);
	expect(s.scrollY).toBe(0);
});
