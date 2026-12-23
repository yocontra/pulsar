import { expect, test } from "./fixtures.ts";
import { isPhone, withMockSession } from "./helpers.ts";

test("sensitive chat keeps prompts out of browser storage", async ({
	page,
	request,
}) => {
	await withMockSession(page, request);
	const marker = crypto.randomUUID();
	let text = "";
	await page.route("**/sensitive", async (route) => {
		const input = route.request().postDataJSON();
		if (input.action === "send") text = input.text;
		await route.fulfill({
			json:
				input.action === "list"
					? []
					: {
							id: "local",
							sessionId: "provider",
							harness: "kiro",
							permissions: [],
							lines: text ? [{ role: "assistant", text }] : [],
							version: text ? 2 : 1,
						},
		});
	});
	// Desktop Home has its own "New agent" buttons; this is the sidebar one.
	await (isPhone() ? page : page.getByRole("complementary", { name: "Pool" }))
		.getByRole("button", { name: "New agent" })
		.click();
	await page.getByRole("radio", { name: "Sensitive", exact: true }).click();
	await page.getByLabel("Local workspace").fill("/workspace");
	await page.getByRole("button", { name: "Open sensitive session" }).click();
	await page.getByPlaceholder("Message this session").fill(marker);
	await page.getByRole("button", { name: "Send", exact: true }).click();
	await expect(page.getByText(marker)).toBeVisible();
	expect(
		await page.evaluate(() => JSON.stringify([localStorage, sessionStorage])),
	).not.toContain(marker);
	await page.getByRole("button", { name: "Close session" }).click();
	await expect(page.getByText(marker)).toHaveCount(0);

	// An unsent message goes back to the standard form, but not to storage.
	const unsent = crypto.randomUUID();
	await page.getByRole("button", { name: "Open sensitive session" }).click();
	await page.getByPlaceholder("Message this session").fill(unsent);
	await page.getByRole("radio", { name: "Standard", exact: true }).click();
	await expect(
		page.getByRole("textbox", { name: "First message" }),
	).toHaveValue(unsent);
	expect(
		await page.evaluate(() => JSON.stringify([localStorage, sessionStorage])),
	).not.toContain(unsent);
});
