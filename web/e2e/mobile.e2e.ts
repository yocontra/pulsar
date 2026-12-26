import { expectCleanCopy } from "./copy.ts";
import { expect, ready, test } from "./fixtures.ts";

test("mobile home opens project broadcast composer and opens PR out", async ({
	page,
}) => {
	await ready(page);
	await expectCleanCopy(page, "Home", "ion-app");
	await page.getByRole("tab", { name: "Projects" }).click();
	const groupCount = page.locator("button.cw-group-count").first();
	await expect(groupCount).toBeVisible();
	await groupCount.click();
	await expect(page.locator("ion-modal h1")).toBeVisible();
	await page.goBack();

	await page.getByRole("button", { name: "Search agents" }).click();
	await page.getByLabel("Search agents and messages").fill("apparish-auth");
	const tile = page
		.getByTestId("wall-tile")
		.filter({ hasText: "apparish-auth" })
		.first();
	await expect(tile).toBeVisible();
	await tile.click();
	const before = await page.locator(".transcript").textContent();
	await expect
		.poll(
			async () => (await page.locator(".transcript").textContent()) !== before,
			{
				timeout: 10_000,
			},
		)
		.toBe(true);
	await page.evaluate(() => {
		const w = window as unknown as { __opened: unknown[] };
		w.__opened = [];
		window.open = (...args: unknown[]) => {
			w.__opened.push(args);
			return null;
		};
	});
	await page.getByRole("button", { name: "More" }).last().click();
	await page.getByRole("menuitem", { name: "Project…" }).click();
	await page.getByRole("menuitem", { name: "Open pull request #1402" }).click();
	expect(
		await page.evaluate(
			() => (window as unknown as { __opened: unknown[] }).__opened,
		),
	).toEqual([
		[
			"https://github.com/acme/apparish/pull/1402",
			"_blank",
			"noopener,noreferrer",
		],
	]);
});
