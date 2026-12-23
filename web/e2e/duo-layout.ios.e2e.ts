import { expect, test } from "./fixtures.ts";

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
