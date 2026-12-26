import { expect, test } from "./fixtures.ts";

test("the agent wall reserves its header and skeleton space during startup", async ({
	page,
}) => {
	let release!: () => void;
	const gate = new Promise<void>((resolve) => {
		release = resolve;
	});
	await page.route(
		/\/api\/v1\/(hello|events|attention|recent|tree|agents)(\?|$)/,
		async (route) => {
			await gate;
			await route.continue();
		},
	);
	try {
		await page.goto("/", { waitUntil: "domcontentloaded" });
		const wall = page.getByTestId("agent-wall");
		await expect(wall).toBeVisible();
		await expect(
			page.locator('[aria-label="Loading agents"] .cw-tile-sk').first(),
		).toBeVisible();
		const seg = page.locator(".cw-seg-wrap");
		const before = await seg.boundingBox();
		release();
		await expect(page.getByTestId("wall-tile").first()).toBeVisible();
		const after = await seg.boundingBox();
		expect(
			Math.abs(before!.y - after!.y),
			JSON.stringify({ before, after }),
		).toBeLessThanOrEqual(1);
	} finally {
		release();
	}
});
