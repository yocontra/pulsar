import { agentId, expect, test } from "./fixtures.ts";

test("Chat opens desktop settings without launching a blocked host", async ({
	page,
	request,
}) => {
	const id = await agentId(request, "name=apparish-auth");
	let calls = 0;
	await page.route("**/api/v1/desktop/**", async (route) => {
		if (route.request().url().endsWith("/machines"))
			return route.fulfill({ json: [] });
		expect(route.request().method()).toBe("GET");
		calls++;
		await route.fulfill({ json: { message: "Check Tailscale policy" } });
	});
	await page.goto(`/#/a/${encodeURIComponent(id)}`);
	await page
		.getByTestId("agent-actions")
		.last()
		.getByRole("button", { name: "More" })
		.click();
	await page.getByText("Open desktop", { exact: true }).last().click();
	await expect(page.getByText("Check Tailscale policy")).toBeVisible();
	await page.getByText("Check again", { exact: true }).click();
	await expect.poll(() => calls).toBeGreaterThan(1);
});
test("Owner can stop from Machines with no agent selected", async ({
	page,
}) => {
	let managed = true;
	await page.route("**/api/v1/desktop/**", async (route) => {
		if (route.request().url().endsWith("/machines"))
			return route.fulfill({ json: [] });
		if (route.request().url().endsWith("/stop")) {
			expect(route.request().method()).toBe("POST");
			managed = false;
		}
		await route.fulfill({
			json: {
				message: managed ? "Desktop active" : "Desktop stopped",
				managed,
			},
		});
	});
	await page.goto("/#/settings/machines");
	await page.getByText("Stop desktop", { exact: true }).click();
	// The first tap only asks: nothing stops before the confirm.
	const sheet = page.getByTestId("actions");
	await expect(sheet).toContainText("This disconnects everyone");
	expect(managed).toBe(true);
	await sheet.getByText("Stop desktop", { exact: true }).click();
	await expect(page.getByText("Desktop stopped")).toBeVisible();
});
test("tailnet warning is visible before launch and cancellation sends nothing", async ({
	page,
}) => {
	let posts = 0;
	await page.route("**/api/v1/desktop/**", async (route) => {
		if (route.request().method() === "POST") posts++;
		return route.fulfill({
			json: route.request().url().endsWith("/machines")
				? []
				: {
						message: "Tailnet access · 15 minutes",
						tailnet: true,
						canOpen: true,
					},
		});
	});
	await page.goto("/#/settings/machines");
	await expect(
		page.getByText(/Anyone on your Tailscale network/),
	).toBeVisible();
	await page.getByText("Start tailnet session", { exact: true }).click();
	await expect(
		page.getByText("Allow for up to 15 minutes", { exact: true }),
	).toBeVisible();
	await page.getByText("Cancel", { exact: true }).last().click();
	await expect(
		page.getByText("Allow for up to 15 minutes", { exact: true }),
	).toBeHidden();
	expect(posts).toBe(0);
});

test("Desktop recovers on reconnect without starting or extending a session", async ({
	page,
}) => {
	await page.addInitScript(() => {
		window.fetch = new Proxy(window.fetch, {
			apply(original, self, args) {
				if (
					String(args[0]).endsWith("/desktop/status") &&
					!sessionStorage.getItem("testConnected")
				)
					return Promise.reject(new TypeError("Failed to fetch"));
				return Reflect.apply(original, self, args);
			},
		});
	});
	let posts = 0;
	const until = Date.now() + 120000;
	await page.route("**/api/v1/desktop/**", (route) => {
		if (route.request().method() === "POST") posts++;
		if (route.request().url().endsWith("/machines"))
			return route.fulfill({ json: [] });

		return route.fulfill({
			json: {
				managed: true,
				canOpen: true,
				until,
				connections: 2,
				message: "Connected",
				tailnet: true,
			},
		});
	});
	await page.goto("/#/settings/machines");
	await expect(page.getByText(/Mac unreachable/)).toBeVisible();
	await page.evaluate(() => sessionStorage.setItem("testConnected", "1"));
	await page.evaluate(() => window.dispatchEvent(new Event("online")));
	await expect(page.getByText("2 connected")).toBeVisible();
	await expect(page.getByText(/\d+:\d\d left/)).toBeVisible();
	await expect(page.getByText("Stop desktop", { exact: true })).toBeVisible();
	await page.evaluate(() => sessionStorage.removeItem("testConnected"));
	await page.evaluate(() => window.dispatchEvent(new Event("online")));
	await expect(page.getByText(/Mac unreachable/)).toBeVisible();
	await expect(page.getByText("Stop desktop", { exact: true })).toBeVisible();
	await expect(page.getByText("Open desktop", { exact: true })).toHaveCount(0);
	expect(posts).toBe(0);
});
test("Unlock refreshes readiness without a launch", async ({ page }) => {
	let locked = true;
	await page.route("**/api/v1/desktop/**", (route) => {
		expect(route.request().method()).toBe("GET");
		if (route.request().url().endsWith("/machines"))
			return route.fulfill({ json: [] });
		return route.fulfill({
			json: locked
				? { message: "Unlock the Mac", retry: true }
				: { message: "Private session", canOpen: true },
		});
	});
	await page.goto("/#/settings/machines");
	await expect(page.getByText("Unlock the Mac")).toBeVisible();
	locked = false;
	await expect(page.getByText("Ready to connect")).toBeVisible({
		timeout: 10000,
	});
	await expect(page.getByText("Open desktop", { exact: true })).toBeVisible();
});
