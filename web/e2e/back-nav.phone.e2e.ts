import type { Page } from "@playwright/test";
import { agentId, expect, ready, test } from "./fixtures.ts";

async function followLink(page: Page, id: string) {
	await page.evaluate((a) => {
		location.hash = `#/a/${encodeURIComponent(a)}`;
	}, id);
	await expect(page).toHaveURL(/#\/a\//);
	await page.locator(".m-composer").last().waitFor();
}

async function expectInApp(page: Page) {
	await expect(page).toHaveURL(/^http:\/\/[^/]+\/(#\/)?$/);
	await expect(page.locator('[data-node="m:studio"]').last()).toBeVisible();
}

test("back navigation and tab switches stay inside the app", async ({
	page,
	request,
}) => {
	const [a, b] = [
		await agentId(request, "name=codex@apparish"),
		await agentId(request, "name=apparish-auth"),
	];
	await ready(page);
	await followLink(page, a);
	await page.goBack();
	await expectInApp(page);
	await page.getByTestId("tab-settings").tap();
	await expect(page).toHaveURL(/#\/settings$/);
	await page.getByTestId("tab-agents").tap();
	await expectInApp(page);
	expect(
		await page.evaluate(
			() => (history.state as { depth?: number } | null)?.depth,
		),
	).toBe(0);

	await followLink(page, a);
	await followLink(page, b);
	await page.goBack();
	await expect(page).toHaveURL(new RegExp(encodeURIComponent(a)));
	await page.getByRole("button", { name: "Back" }).last().tap();
	await expectInApp(page);
	await page.getByTestId("tab-settings").tap();
	await page.getByTestId("tab-settings").tap();
	await page.getByTestId("tab-agents").tap();
	await expectInApp(page);
	await page.getByTestId("tab-settings").tap();
	await page.goBack();
	await expectInApp(page);
});
