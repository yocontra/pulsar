import { expect, test } from "./fixtures.ts";
import { isPhone, withMockSession } from "./helpers.ts";

const NETWORK = /Failed to load resource|due to access control checks/;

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

test("a failed refresh during a send does not stop later refreshes", async ({
	page,
	request,
	errors,
}) => {
	await withMockSession(page, request);
	let reads = 0;
	let failRead = () => {};
	const failing = new Promise<void>((ok) => {
		failRead = ok;
	});
	await page.route("**/sensitive", async (route) => {
		const { action } = route.request().postDataJSON();
		if (action === "read" && ++reads === 1) {
			await failing;
			return route.abort("failed");
		}
		await route.fulfill({
			json:
				action === "list"
					? []
					: {
							id: "local",
							sessionId: "provider",
							harness: "kiro",
							permissions: [],
							lines: [
								{ role: "assistant", text: reads > 1 ? "The answer" : "Hi" },
							],
							version: reads + 1,
						},
		});
	});
	await (isPhone() ? page : page.getByRole("complementary", { name: "Pool" }))
		.getByRole("button", { name: "New agent" })
		.click();
	await page.getByRole("radio", { name: "Sensitive", exact: true }).click();
	await page.getByLabel("Local workspace").fill("/workspace");
	await page.getByRole("button", { name: "Open sensitive session" }).click();
	await expect.poll(() => reads).toBe(1);
	await page.getByPlaceholder("Message this session").fill("question");
	await page.getByRole("button", { name: "Send", exact: true }).click();
	await expect(page.getByPlaceholder("Message this session")).toHaveValue("");
	failRead();
	await expect(page.getByText("The answer")).toBeVisible();
	errors.splice(0, errors.length, ...errors.filter((e) => !NETWORK.test(e)));
});

test("a sensitive session survives a lost connection and says when it ends", async ({
	page,
	request,
	errors,
}) => {
	await withMockSession(page, request);
	let mode: "ok" | "offline" | "gone" = "ok";
	let failed = 0;
	await page.route("**/sensitive", (route) => {
		const { action } = route.request().postDataJSON();
		if (action === "read" && mode !== "ok") {
			failed++;
			return mode === "offline"
				? route.abort()
				: route.fulfill({
						status: 404,
						json: { error: { code: "not_found", message: "Session ended" } },
					});
		}
		return route.fulfill({
			json:
				action === "list"
					? []
					: {
							id: "local",
							sessionId: "provider",
							harness: "kiro",
							permissions: [],
							lines: [],
							version: 1,
						},
		});
	});
	await page.evaluate(() => {
		location.hash = "#/new?sensitive=1";
	});
	await page.getByLabel("Local workspace").fill("/workspace");
	await page.getByRole("button", { name: "Open sensitive session" }).click();
	const box = page.getByPlaceholder("Message this session");
	await box.fill("not sent yet");
	mode = "offline";
	await expect.poll(() => failed, { timeout: 15_000 }).toBeGreaterThan(1);
	await expect(box).toHaveValue("not sent yet");
	failed = 0;
	mode = "gone";
	await expect(box).toHaveCount(0, { timeout: 15_000 });
	await expect(page.getByRole("alert")).toContainText(
		"Couldn't keep the session open.",
	);
	// The failed requests are the subject of this test.
	errors.length = 0;
});
