import { expect, test } from "./fixtures.ts";
import { setInsets } from "./ui-audit.ts";

// Phone Home, Inbox and Settings at the default text size and at Larger Text:
// nothing runs past the right edge, and the tab pages say where you are.
for (const fontSize of [17, 23]) {
	test(`home action chips wrap inside the screen at ${fontSize} px`, async ({
		page,
	}) => {
		await page.setViewportSize({ width: 390, height: 844 });
		await setInsets(page, { fontSize });
		await page.goto("/#/");
		const nav = page.getByRole("navigation", { name: "Agent actions" });
		await expect(nav.getByRole("button").first()).toBeVisible();
		const box = await nav.evaluate((el) => ({
			scroll: el.scrollWidth,
			client: el.clientWidth,
			right: Math.max(
				...[...el.querySelectorAll("button")].map(
					(b) => b.getBoundingClientRect().right,
				),
			),
		}));
		expect(box.scroll).toBeLessThanOrEqual(box.client + 1);
		expect(box.right).toBeLessThanOrEqual(390);
	});
}

test("home section headers share one left edge", async ({ page }) => {
	await page.setViewportSize({ width: 390, height: 844 });
	await page.goto("/#/");
	const heads = page.locator(".p-home-body .p-section h2");
	await expect(heads.first()).toBeVisible();
	const lefts = await heads.evaluateAll((els) =>
		els
			.filter((el) => el.getClientRects().length > 0)
			.map((el) => Math.round(el.getBoundingClientRect().left)),
	);
	expect(new Set(lefts).size).toBe(1);
});

test("home glass wall switches between All, Projects, and Tasks", async ({
	page,
}) => {
	await page.setViewportSize({ width: 390, height: 844 });
	await page.goto("/#/");
	const wall = page.getByTestId("agent-wall");
	await expect(wall).toBeVisible();
	await expect(wall.getByTestId("wall-tile").first()).toBeVisible();

	await wall.getByRole("tab", { name: "Projects" }).click();
	await expect(
		wall.getByText(/open, \d+ (in all|loaded)/).first(),
	).toBeVisible();

	await wall.getByRole("tab", { name: "Tasks" }).click();
	const heads = wall.getByTestId("wall-task-card").locator(".cw-task-head");
	await expect(heads.first()).toHaveAttribute("aria-expanded", "true");
	// The user can close a card, and another card does not open in its place.
	await heads.nth(1).click();
	await expect(heads.nth(1)).toHaveAttribute("aria-expanded", "true");
	await heads.nth(1).click();
	await expect(wall.locator('.cw-task-head[aria-expanded="true"]')).toHaveCount(
		0,
	);

	await wall.getByRole("tab", { name: "All" }).click();
	await expect(wall.getByTestId("wall-tile").first()).toBeVisible();
});

test("inbox rows show the agent's mark with the request type", async ({
	page,
}) => {
	await page.goto("/#/needs");
	const row = page.locator(".p-attn:has(.p-request-meta)").first();
	await expect(row.locator(".p-req-badge")).toBeVisible();
	await expect(row.locator(".ds-avatar")).toBeVisible();
	await expect(page.locator("h1.p-tab-title").last()).toHaveText("Inbox");
});

test("settings has a title and opens an extension section by its short name", async ({
	page,
}) => {
	await page.goto("/#/settings");
	await expect(
		page.getByRole("heading", { name: "Settings", level: 1 }),
	).toBeVisible();
	await page.goto("/#/settings/usage-limits");
	await expect(page.getByTestId("settings-detail")).toBeVisible();
	await expect(page.getByText("Page not found")).toHaveCount(0);
	await page.goto("/#/settings/no-such-section");
	await expect(page.getByText("Page not found").first()).toBeVisible();
});
