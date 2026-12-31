import { allowError, expect, test } from "./fixtures.ts";
import { withMockSession } from "./helpers.ts";

test("sensitive chat keeps prompts out of browser storage", async ({
	browser,
	screen,
	request,
}) => {
	await withMockSession(browser, request);
	const marker = crypto.randomUUID();
	let text = "";
	await browser.route("**/sensitive", async (route) => {
		const input = JSON.parse(route.request.postData ?? "{}");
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
	await screen
		.getByRole("complementary", { name: "Pool" })
		.getByRole("button", { name: "New agent" })
		.click();
	await screen.getByRole("radio", { name: "Sensitive" }).click();
	await screen.getByLabel("Local workspace").fill("/workspace");
	await screen.getByRole("button", { name: "Open sensitive session" }).click();
	await screen.getByPlaceholder("Message this session").fill(marker);
	await screen.getByRole("button", { name: "Send" }).click();
	await expect(screen.getByText(marker)).toBeVisible();
	expect(
		await browser.evaluate<string>(() =>
			JSON.stringify([localStorage, sessionStorage]),
		),
	).not.toContain(marker);
	await screen.getByRole("button", { name: "Close session" }).click();
	await expect(screen.getByText(marker)).toHaveCount(0);

	const unsent = crypto.randomUUID();
	await screen.getByRole("button", { name: "Open sensitive session" }).click();
	await screen.getByPlaceholder("Message this session").fill(unsent);
	await screen.getByRole("radio", { name: "Standard" }).click();
	await expect(
		screen.getByRole("textbox", { name: "First message" }),
	).toHaveValue(unsent);
	expect(
		await browser.evaluate<string>(() =>
			JSON.stringify([localStorage, sessionStorage]),
		),
	).not.toContain(unsent);
});

test("a failed refresh during a send does not stop later refreshes", async ({
	browser,
	screen,
	request,
	errors,
}) => {
	await withMockSession(browser, request);
	let reads = 0;
	const failing = Promise.withResolvers<void>();
	await browser.route("**/sensitive", async (route) => {
		const { action } = JSON.parse(route.request.postData ?? "{}");
		if (action === "read" && ++reads === 1) {
			await failing.promise;
			return route.abort();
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
	await screen
		.getByRole("complementary", { name: "Pool" })
		.getByRole("button", { name: "New agent" })
		.click();
	await screen.getByRole("radio", { name: "Sensitive" }).click();
	await screen.getByLabel("Local workspace").fill("/workspace");
	await screen.getByRole("button", { name: "Open sensitive session" }).click();
	await expect.poll(() => reads).toBe(1);
	await screen.getByPlaceholder("Message this session").fill("question");
	await screen.getByRole("button", { name: "Send" }).click();
	await expect(screen.getByPlaceholder("Message this session")).toHaveValue("");
	failing.resolve();
	await expect(screen.getByText("The answer")).toBeVisible();
	allowError(errors, /Failed to load resource|Failed to fetch|ERR_FAILED/);
});

test("a sensitive session survives a lost connection and says when it ends", async ({
	browser,
	screen,
	request,
	errors,
}) => {
	await withMockSession(browser, request);
	let mode: "ok" | "offline" | "gone" = "ok";
	let failed = 0;
	await browser.route("**/sensitive", (route) => {
		const { action } = JSON.parse(route.request.postData ?? "{}");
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
	await browser.evaluate(() => {
		location.hash = "#/new?sensitive=1";
		return null;
	});
	await screen.getByLabel("Local workspace").fill("/workspace");
	await screen.getByRole("button", { name: "Open sensitive session" }).click();
	const box = screen.getByPlaceholder("Message this session");
	await box.fill("not sent yet");
	mode = "offline";
	await expect.poll(() => failed, { timeout: 15_000 }).toBeGreaterThan(1);
	await expect(box).toHaveValue("not sent yet");
	failed = 0;
	mode = "gone";
	await expect(box).toHaveCount(0, { timeout: 15_000 });
	await expect(screen.getByRole("alert")).toContainText(
		"Couldn't keep the session open.",
	);
	allowError(errors, /Failed to load resource|Failed to fetch|ERR_FAILED|404/);
});
