import { agentId, expect, test } from "./fixtures.ts";
import { mockRealtime, openAgent, VIEWPORTS } from "./helpers.ts";

const DUO = { width: 951, height: 669 };
const LANDSCAPE = { width: 667, height: 375 };
/* iOS reports the rail of the closed Duo as a side inset for the full height,
   but the clock and Wi-Fi end here. */
const RAIL = { left: VIEWPORTS.duoCover.width - 84, bottom: 150 };

test("wide sidebar: Settings sits in the head and the list reaches the bottom", async ({
	page,
}) => {
	await page.setViewportSize(DUO);
	await page.goto("/#/");
	const side = page.getByRole("complementary", { name: "Workspace" });
	const settings = side.getByRole("link", { name: "Settings" });
	const inbox = side.getByRole("link", { name: /^Inbox/ });
	await expect(settings).toBeVisible();
	const [s, i, list] = await Promise.all([
		settings.boundingBox(),
		inbox.boundingBox(),
		side.locator(".p-workspace-list").boundingBox(),
	]);
	expect(Math.abs(s!.y + s!.height / 2 - (i!.y + i!.height / 2))).toBeLessThan(
		2,
	);
	expect(s!.width).toBeGreaterThanOrEqual(44);
	expect(s!.height).toBeGreaterThanOrEqual(44);
	expect(list!.y + list!.height).toBeGreaterThanOrEqual(DUO.height - 1);
	await settings.tap();
	await expect(page).toHaveURL(/#\/settings/);
});

test("front screen Home: room above the title row, with and without a top inset", async ({
	page,
}) => {
	await page.setViewportSize(VIEWPORTS.duoCover);
	await page.goto("/#/");
	const bar = page.locator("ion-nav .p-home-wall-bar").last();
	await expect(bar).toBeVisible();
	const top = async () => (await bar.boundingBox())!.y;
	expect(await top()).toBeGreaterThanOrEqual(16);
	await page.evaluate(() =>
		document.documentElement.style.setProperty("--sat", "50px"),
	);
	await expect.poll(top).toBeGreaterThanOrEqual(58);
	await bar.getByRole("button", { name: "Search agents" }).tap();
	const search = page.locator("ion-nav .p-home-search").last();
	await expect(search).toBeVisible();
	const [b, s] = await Promise.all([bar.boundingBox(), search.boundingBox()]);
	expect(s!.y).toBeGreaterThanOrEqual(b!.y + b!.height);
});

test("side insets move a card in once, level with the title", async ({
	page,
}) => {
	await page.setViewportSize(LANDSCAPE);
	for (const path of ["/#/needs", "/#/settings"]) {
		await page.goto(path);
		await page.evaluate(() => {
			for (const side of ["--sal", "--sar"])
				document.documentElement.style.setProperty(side, "30px");
		});
		const card = page.locator("ion-nav .k-list:visible").first();
		await expect(card).toBeVisible();
		await expect
			.poll(async () => {
				const b = (await card.boundingBox())!;
				return [Math.round(b.x), Math.round(b.width)];
			})
			.toEqual([46, LANDSCAPE.width - 92]);
	}
});

test("the closed Duo's clock rail takes only the space beside the clock", async ({
	page,
	request,
}) => {
	await page.addInitScript(() =>
		addEventListener("DOMContentLoaded", () =>
			document.documentElement.style.setProperty("--sar", "84px"),
		),
	);
	await page.setViewportSize(VIEWPORTS.duoCover);
	const full = VIEWPORTS.duoCover.width - 24;
	const right = async (selector: string) => {
		const box = await page.locator(selector).last().boundingBox();
		return box ? box.x + box.width : 0;
	};
	for (const [path, below, beside] of [
		["/#/", ".cw-grid", ".p-tip"],
		["/#/needs", ".p-page .k-list", ".p-page .p-tab-title"],
		["/#/settings", ".p-theme-picker", ".p-page section .k-list >> nth=0"],
		["/#/rooms", ".p-page .rooms-item", ".rooms-shortcuts"],
		["/#/new", ".ld-foot, .ld-body > :nth-child(2)", ".ld-mode"],
		["/#/broadcast", ".bc-compose textarea", ".bc-head"],
	] as const) {
		await page.goto(path);
		await expect.poll(() => right(below), path).toBeGreaterThan(full);
		const top = async () =>
			(await page.locator(beside).last().boundingBox())!.y;
		await expect.poll(top, path).toBeLessThan(RAIL.bottom);
		expect(await right(beside), path).toBeLessThanOrEqual(RAIL.left + 1);
	}
	await openAgent(page, request, "codex@apparish");
	await expect.poll(() => right(".p-agent .ds-conv")).toBeGreaterThan(full);
	expect(await right(".p-agent .m-composer")).toBeGreaterThan(full);
	expect(await right(".p-agent-header ion-buttons")).toBeLessThanOrEqual(
		RAIL.left,
	);
	await mockRealtime(request, {
		action: "turn",
		id: await agentId(request, "name=apparish-auth"),
		kind: "finished",
		summary: { text: "Fixed the login redirect.", files: 2 },
	});
	await expect
		.poll(() => right('[data-testid="agent-alert-banner"]'))
		.toBeGreaterThan(RAIL.left / 2);
	expect(await right('[data-testid="agent-alert-banner"]')).toBeLessThanOrEqual(
		RAIL.left,
	);
});

test("the action buttons on Home share one row on every iPhone width", async ({
	page,
}) => {
	for (const width of [320, 375, 440]) {
		await page.setViewportSize({ width, height: 700 });
		await page.goto("/#/");
		const row = page.locator(".p-home-scopes button");
		await expect(row.filter({ hasText: "Broadcast" })).toBeVisible();
		const boxes = await row.evaluateAll((all) =>
			all.map((b) => {
				const r = b.getBoundingClientRect();
				return { y: r.y, right: r.right, cut: b.scrollWidth > b.clientWidth };
			}),
		);
		expect(new Set(boxes.map((b) => b.y)).size, `${width}`).toBe(1);
		expect(Math.max(...boxes.map((b) => b.right))).toBeLessThanOrEqual(width);
		expect(boxes.some((b) => b.cut)).toBe(false);
	}
});

for (const [name, size] of Object.entries({
	duo: DUO,
	phone: { width: 390, height: 844 },
})) {
	test(`${name} Inbox: room over the title, and a tile goes to its group`, async ({
		page,
	}) => {
		await page.setViewportSize(size);
		await page.goto("/#/needs");
		const title = page.getByRole("heading", { name: "Inbox", level: 1 });
		await expect(title).toBeVisible();
		expect((await title.boundingBox())!.y).toBeGreaterThanOrEqual(20);
		await page.getByRole("button", { name: /^Questions, \d+ waiting$/ }).tap();
		await expect(
			page.locator('[data-request-group="question"]:visible'),
		).toBeInViewport();
	});

	test(`${name} project sheet: agents and the message field are in view`, async ({
		page,
	}) => {
		await page.setViewportSize(size);
		await page.goto(`/#/n/${encodeURIComponent("m:studio/p:apparish")}`);
		const sheet = page.locator("ion-modal.p-scope-sheet");
		await expect(
			sheet.getByRole("heading", { name: "apparish", exact: true }),
		).toBeVisible();
		await expect(sheet.locator(".m-composer textarea")).toBeInViewport({
			ratio: 0.99,
		});
		const row = sheet.getByRole("button", { name: /^apparish-auth/ });
		await expect(row).toBeInViewport({ ratio: 0.99 });
		await row.tap();
		await expect(page).toHaveURL(/#\/a\//);
	});
}

// iOS reports this when the phone unfolds while the keyboard is open.
test("the page stays visible when iOS reports a negative visible height", async ({
	page,
	request,
}) => {
	await page.setViewportSize({ width: 951, height: 669 });
	await openAgent(page, request, "name=apparish-auth");
	const field = page.locator(".m-composer textarea");
	await field.focus();
	await page.evaluate(() => {
		const vv = window.visualViewport!;
		Object.defineProperty(vv, "height", { configurable: true, value: -132 });
		vv.dispatchEvent(new Event("resize"));
	});
	await expect(field).not.toBeFocused();
	await expect(page.locator("html")).not.toHaveAttribute("data-vv");
	expect((await page.locator("ion-nav").boundingBox())!.height).toBe(669);
	await expect(page.locator(".m-composer")).toBeInViewport();
});

// The keyboard covers the page for a moment after the field loses focus.
test("the sidebar and the conversation keep their place when the keyboard closes", async ({
	page,
	request,
}) => {
	await page.setViewportSize(DUO);
	await openAgent(page, request, "status=idle machine=edge-19");
	const list = page.locator(".p-workspace-list");
	const top = () => list.evaluate((el) => el.scrollTop);
	await expect
		.poll(() =>
			list.evaluate((el) => {
				el.scrollTop = 300;
				return el.scrollTop;
			}),
		)
		.toBe(300);
	await list.evaluate((el) => el.setAttribute("data-e2e-same", ""));
	const fromEnd = () =>
		page
			.locator(".p-agent .ds-scroller > div")
			.first()
			.evaluate((s) => s.scrollHeight - s.scrollTop - s.clientHeight);
	await expect.poll(fromEnd).toBeLessThan(2);
	const field = page.locator(".m-composer textarea");
	await field.focus();
	await page.setViewportSize({ width: DUO.width, height: 337 });
	await field.blur();
	await page.waitForTimeout(300);
	await expect(list).toHaveAttribute("data-e2e-same", "");
	await page.setViewportSize(DUO);
	await expect(list).toHaveAttribute("data-e2e-same", "");
	expect(await top()).toBe(300);
	await expect.poll(fromEnd).toBeLessThan(2);
});

test("closed Duo Inbox Updates uses full width below the clock rail", async ({
	page,
}) => {
	await page.addInitScript(() =>
		addEventListener("DOMContentLoaded", () =>
			document.documentElement.style.setProperty("--sar", "84px"),
		),
	);
	await page.setViewportSize(VIEWPORTS.duoCover);
	await page.goto("/#/needs");
	await page.getByRole("tab", { name: /Updates/i }).tap();
	const card = page.locator(".p-needs .cu-list").first();
	await expect(card).toBeVisible();
	const full = VIEWPORTS.duoCover.width - 36;
	await expect
		.poll(async () => {
			const b = await card.boundingBox();
			return b ? b.x + b.width : 0;
		})
		.toBeGreaterThan(full);
});

test("unfolding Duo from closed Home keeps workspace and pages clickable", async ({
	page,
}) => {
	await page.setViewportSize(VIEWPORTS.duoCover);
	await page.goto("/#/");
	const searchBtn = page.locator(".p-home-search-btn");
	await expect(searchBtn).toBeVisible();
	const sb = (await searchBtn.boundingBox())!;
	expect(sb.width).toBeGreaterThanOrEqual(44);
	expect(sb.height).toBeGreaterThanOrEqual(44);
	await page.setViewportSize(DUO);
	await expect(page.locator(".p-workspace")).toBeVisible();
	await page.locator('[data-testid="tab-needs"]').tap();
	await expect(page).toHaveURL(/#\/needs/);
	await page.locator('[data-testid="tab-settings"]').tap();
	await expect(page).toHaveURL(/#\/settings/);
	await page.locator('[data-testid="tab-agents"]').tap();
	await expect(page).toHaveURL(/#\/$/);
});

test("agent top nav bar buttons are >= 44px and clear the title", async ({
	page,
	request,
}) => {
	await page.setViewportSize({ width: 390, height: 844 });
	await openAgent(page, request, "name=apparish-auth");
	const backBtn = page.locator(".p-agent-header ion-button.p-back");
	const title = page.locator(".p-agent-header ion-title");
	await expect(backBtn).toBeVisible();
	const [bb, tb] = await Promise.all([
		backBtn.boundingBox(),
		title.boundingBox(),
	]);
	expect(bb!.width).toBeGreaterThanOrEqual(44);
	expect(bb!.height).toBeGreaterThanOrEqual(44);
	expect(tb!.x).toBeGreaterThanOrEqual(bb!.x + bb!.width - 1);
	const actions = page.locator(".p-agent-header .p-agent-actions ion-button");
	const count = await actions.count();
	expect(count).toBeGreaterThan(0);
	for (let i = 0; i < count; i++) {
		const ab = await actions.nth(i).boundingBox();
		if (!ab || ab.width === 0) continue;
		expect(ab.width).toBeGreaterThanOrEqual(44);
		expect(ab.height).toBeGreaterThanOrEqual(44);
	}
});
