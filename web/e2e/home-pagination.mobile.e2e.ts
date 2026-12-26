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
	await expect.poll(() => cursors.length).toBeGreaterThanOrEqual(1);
	const afterPage1 = cursors.length;
	await expect(more).toBeVisible();
	await more.click();
	await expect.poll(() => cursors.length).toBeGreaterThan(afterPage1);
	const afterPage2 = cursors.length;
	await expect(more).toBeVisible();
	await more.click();
	await expect.poll(() => cursors.length).toBeGreaterThan(afterPage2);

	expect(new Set(cursors).size).toBeGreaterThanOrEqual(3);
	expect(seenIds.length - new Set(seenIds).size, "duplicate paged ids").toBe(0);
	const tileIds = await page
		.getByTestId("wall-tile")
		.evaluateAll((els) => els.map((el) => el.getAttribute("data-agent") ?? ""));
	expect(tileIds.length - new Set(tileIds).size, "duplicate wall tiles").toBe(
		0,
	);
	expect(tileIds.length).toBeGreaterThanOrEqual(seenIds.length);
});
