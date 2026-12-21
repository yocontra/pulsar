import { expect, test } from "./fixtures.ts";
import { expectElementFits, isPhone } from "./helpers.ts";

test("Catch up keeps results readable and filters accessible on narrow screens", async ({
	page,
}) => {
	const project = `mobile-${"long-project-".repeat(6)}`;
	const item = {
		at: Date.now(),
		project,
		machine: "very-long-host-".repeat(6),
		name: `Review ${"sync-".repeat(18)}`,
		text: "Fixed the layout and checked the report.",
		files: 12,
		failed: true,
	};
	await page.route("**/api/v1/catch-up", async (route) => {
		const { requests } = await (await route.fetch()).json();
		await route.fulfill({
			json: {
				requests,
				items: [
					{ ...item, id: "one" },
					{ ...item, id: "two", failed: false },
					{ ...item, id: "three", files: 0, failed: false, project: "docs" },
				],
			},
		});
	});
	if (isPhone()) await page.setViewportSize({ width: 375, height: 812 });
	await page.goto("/#/catch-up");
	const feed = page.locator(".catch-up");
	const row = feed.locator("li[data-conversation=one]");
	await expect(row).toBeVisible();
	if (isPhone()) {
		expect((await row.boundingBox())!.width).toBeGreaterThanOrEqual(340);
		expect(
			(await row.locator(".cu-result p").boundingBox())!.width,
		).toBeGreaterThan(190);
		await page.setViewportSize({ width: 320, height: 680 });
		expect((await row.boundingBox())!.width).toBeGreaterThanOrEqual(285);
		const heading = feed.locator(".cu-project").first();
		expect((await heading.boundingBox())!.height).toBeLessThanOrEqual(48);
		for (const name of ["Review turn", "Mark read"]) {
			expect(
				(await row.getByRole("button", { name }).boundingBox())!.height,
			).toBeGreaterThanOrEqual(44);
		}
	}
	for (const el of [
		feed,
		row,
		feed.getByRole("group", { name: "Filter turns" }),
		row.locator(".catch-up-actions"),
	])
		await expectElementFits(el);
	await feed.getByRole("button", { name: "Failed", exact: true }).click();
	await expect(feed.locator("li[data-result]")).toHaveCount(1);
	await feed.getByLabel("Choose project").selectOption("docs");
	await feed.getByRole("button", { name: "Reset filters" }).click();
	await expect(feed.locator("li[data-result]")).toHaveCount(3);
	await feed.getByLabel("Choose project").selectOption(project);
	await expect(feed.locator("li[data-result]")).toHaveCount(2);
});
