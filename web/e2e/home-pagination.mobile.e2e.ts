import { expect, ready, test } from "./fixtures.ts";

test("mobile agent wall pages agents without duplicates", async ({ page }) => {
	const cursors: Array<string | null> = [];
	const seenIds: string[] = [];
	await page.route(/\/api\/v1\/agents\?/, async (r) => {
		const u = new URL(r.request().url());
		u.searchParams.set("limit", "20");
		const res = await r.fetch({ url: u.toString() });
		const body = (await res.json()) as {
			items: Array<{ id: string }>;
			nextCursor?: string | null;
		};
		cursors.push(u.searchParams.get("cursor"));
		for (const item of body.items) seenIds.push(item.id);
		return r.fulfill({ response: res, json: body });
	});

	await ready(page);
	const wall = page.getByTestId("agent-wall");
	const more = wall.locator("button.cw-more-btn");
	await expect(more).toBeVisible();
	const count1 = await page.getByTestId("wall-tile").count();
	await more.click();
	await expect
		.poll(() => page.getByTestId("wall-tile").count())
		.toBeGreaterThan(count1);
	const count2 = await page.getByTestId("wall-tile").count();
	await expect(more).toBeVisible();
	await more.click();
	await expect
		.poll(() => page.getByTestId("wall-tile").count())
		.toBeGreaterThan(count2);

	expect(new Set(cursors).size).toBeGreaterThanOrEqual(3);
	const tileIds = await page
		.getByTestId("wall-tile")
		.evaluateAll((els) => els.map((el) => el.getAttribute("data-agent") ?? ""));
	expect(tileIds.length - new Set(tileIds).size, "duplicate wall tiles").toBe(
		0,
	);
	expect(seenIds.length).toBeGreaterThanOrEqual(tileIds.length);
});
