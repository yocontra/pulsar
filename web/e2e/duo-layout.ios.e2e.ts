import { expect, test } from "./fixtures.ts";
import { openAgent, VIEWPORTS } from "./helpers.ts";

const DUO = { width: 951, height: 669 };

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
	await page.setViewportSize(VIEWPORTS.duoCover);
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
			.toEqual([46, VIEWPORTS.duoCover.width - 92]);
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
	await list.evaluate((el) => {
		el.scrollTop = 300;
		el.setAttribute("data-e2e-same", "");
	});
	await expect.poll(top).toBe(300);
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
