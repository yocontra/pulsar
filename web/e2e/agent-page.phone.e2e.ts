import type { Page } from "@playwright/test";
import { agentId, expect, scrollConversationUp, test } from "./fixtures.ts";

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
	const [h1, act] = [
		(await bar(page).locator("h1").boundingBox())!,
		(await actions(page).boundingBox())!,
	];
	expect(h1.x + h1.width).toBeLessThanOrEqual(act.x + 1);
	expect(act.x + act.width).toBeLessThanOrEqual(page.viewportSize()!.width);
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

test("header action breakpoints, iPhone text size, and menu icon sizing", async ({
	page,
	request,
}, info) => {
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
	if (info.project.name === "android")
		await expect(bar(page).locator(".p-back")).toHaveClass(/is-md/);
	await fits(page);

	await open(page, id, 320);
	await expect.poll(() => shownActions(page)).toEqual(["Changes", "More"]);
	await fits(page);
	const badge = actions(page).locator(".p-changes-btn span.ds-num");
	await expect(badge).toBeVisible();
	expect(
		await badge.evaluate((el) => {
			el.textContent = "99+";
			const b = el.getBoundingClientRect(),
				host = el.closest("ion-button")!.getBoundingClientRect();
			return b.right <= host.right - 1 && b.top >= host.top;
		}),
	).toBe(true);
	await more(page).click();
	const items = page
		.getByRole("menu", { name: "apparish-auth actions" })
		.getByRole("menuitem");
	await expect(items.first()).toHaveText("Find in messages");
	const labels = await items.allTextContents();
	if (labels.includes("Stop turn…")) expect(labels.at(-1)).toBe("Stop turn…");
	expect(
		await items
			.first()
			.evaluate(
				(el) => getComputedStyle(el.closest(".k-list")!).marginBlockStart,
			),
	).toBe("0px");
	await expect(items.filter({ hasText: "Hand off" })).toHaveCount(1);
	await expect(
		page.locator(".session-top button", { hasText: "Hand off" }),
	).toHaveCount(0);
	expect(await items.count()).toBeLessThanOrEqual(6);
	await expect(items.last()).toBeInViewport();
	await items.filter({ hasText: "Session…" }).click();
	await page.getByRole("menuitem", { name: "Back", exact: true }).click();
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
	const plusSize = await page
		.getByRole("menu", { name: "Message options" })
		.getByRole("menuitem")
		.first()
		.evaluate((el) => {
			const cs = getComputedStyle(el.querySelector("svg")!);
			return `${cs.width}x${cs.height}`;
		});
	expect(sizes).toEqual(sizes.map(() => plusSize));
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
	// Clear of the indicator bar (its top is 13 px up), but not of the full
	// 34 px inset: that read as an empty band under the dock.
	const gap =
		vh - ((await dock.boundingBox())!.y + (await dock.boundingBox())!.height);
	expect(gap).toBeGreaterThanOrEqual(14);
	expect(gap).toBeLessThanOrEqual(20);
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
	await (info.project.name === "ios" ? field.tap() : field.focus());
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
	expect(s.dockBottom).toBeGreaterThanOrEqual(vh - 310);
	expect(s.scrollY).toBe(0);
});

test("settings push a detail page and give one pulse per tap", async ({
	page,
}) => {
	await page.addInitScript(() => {
		Object.defineProperty(navigator, "vibrate", {
			value: () => {
				document.body.dataset.pulses = String(
					Number(document.body.dataset.pulses ?? 0) + 1,
				);
				return true;
			},
		});
	});
	await page.emulateMedia({ reducedMotion: "no-preference" });
	await page.setViewportSize({ width: 375, height: 812 });
	await page.goto("/#/settings");
	const row = page.getByRole("button", { name: "Agent control", exact: true });
	await expect(row).toBeVisible();
	await expect(
		page.getByRole("radio", { name: /Allow their own agents/ }),
	).toHaveCount(0);
	await row.tap();
	await expect(page).toHaveURL(/#\/settings\/control$/);
	await expect(
		page.getByRole("radio", { name: /Allow their own agents/ }),
	).toBeVisible();
	await expect(page.locator("body")).toHaveAttribute("data-pulses", "1");
	await page.getByRole("button", { name: "Back", exact: true }).last().tap();
	await expect(row).toBeVisible();
});

test("toolbar and message controls have separate thumb targets at 320px", async ({
	page,
	request,
}) => {
	const id = await agentId(request, "name=apparish-auth");
	await open(page, id, 320);
	const dock = page.locator(".p-agent .m-composer");
	await dock
		.getByRole("textbox", { name: "Message", exact: true })
		.fill("Draft");
	const chip = dock.getByTestId("mode-chip");
	await expect(chip).toBeVisible();
	for (const row of [
		bar(page).locator("ion-button:visible"),
		dock.locator(".m-send:visible,.m-prio-btn:visible"),
	]) {
		const boxes = await row.evaluateAll((els) =>
			els
				.map((el) => el.getBoundingClientRect().toJSON())
				.sort((a, b) => a.x - b.x),
		);
		expect(boxes.length).toBeGreaterThanOrEqual(3);
		for (const [i, b] of boxes.entries()) {
			expect(b.width).toBeGreaterThanOrEqual(44);
			expect(b.height).toBeGreaterThanOrEqual(44);
			expect(b.left).toBeGreaterThanOrEqual(boxes[i - 1]?.right ?? 0);
			expect(b.right).toBeLessThanOrEqual(320);
		}
	}
	expect(
		await chip.evaluate((el) => {
			const r = el.getBoundingClientRect();
			return [-21, 21].every((d) =>
				el.contains(
					document.elementFromPoint(
						r.left + r.width / 2,
						r.top + r.height / 2 + d,
					),
				),
			);
		}),
	).toBe(true);
});

test("long landscape drafts keep the conversation visible", async ({
	page,
	request,
}) => {
	await page.setViewportSize({ width: 812, height: 375 });
	await open(page, await agentId(request, "name=apparish-auth"));
	const dock = page.locator(".p-agent .m-composer");
	await expect(dock.getByTestId("mode-chip")).toBeVisible();
	const input = dock.getByRole("textbox", { name: "Message", exact: true });
	const draft = "Review this change\n".repeat(12);
	await input.fill(draft);
	await expect(input).toHaveValue(draft);
	// Landscape is wide enough for md: utilities; iOS still needs 16px or more.
	expect(
		await input.evaluate((el) => parseFloat(getComputedStyle(el).fontSize)),
	).toBeGreaterThanOrEqual(16);
	const scroller = page.locator(".ds-scroller > div:first-child");
	await expect
		.poll(async () => {
			await scrollConversationUp(scroller, "top");
			return page.locator(".p-approval-banner").isVisible();
		})
		.toBe(true);
	await expect
		.poll(async () => {
			const head = (await bar(page).boundingBox())!;
			return (await dock.boundingBox())!.y - head.y - head.height;
		})
		.toBeGreaterThan(110);
	expect(await input.evaluate((el) => el.scrollHeight > el.clientHeight)).toBe(
		true,
	);
});

test("Larger Text: the composer option chips show their full values", async ({
	page,
	request,
}) => {
	const id = await agentId(request, "name=codex@apparish machine=studio");
	await page.setViewportSize({ width: 390, height: 844 });
	await page.goto(`/#/a/${encodeURIComponent(id)}`);
	const dock = page.locator(".p-agent .m-composer");
	await expect(dock.getByRole("button", { name: /^Delivery: / })).toBeVisible();
	await expect(dock.getByTestId("mode-chip")).toBeVisible();
	await page.evaluate(() =>
		document.documentElement.style.setProperty("font-size", "23px"),
	);
	await expect(page.locator("html")).toHaveAttribute("data-text-size", "large");
	const chips = dock.locator(".composer-chip:visible");
	const cut = await chips.evaluateAll((els) =>
		els
			.flatMap((el) => [el, ...el.querySelectorAll(".truncate, .lp-value")])
			.filter((n) => n.scrollWidth > n.clientWidth + 1)
			.map((n) => n.textContent),
	);
	expect(cut).toEqual([]);
	for (const box of await chips.evaluateAll((els) =>
		els.map((el) => el.getBoundingClientRect().toJSON()),
	)) {
		expect(box.left).toBeGreaterThanOrEqual(0);
		expect(box.right).toBeLessThanOrEqual(390);
	}
});
