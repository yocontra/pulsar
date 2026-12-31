import { agentId, expect, test } from "./fixtures.ts";
import { expectNoHorizontalOverflow, isPhone, mockPost } from "./helpers.ts";

test("editing a broadcast retires its confirmation and late recipient check", async ({
	page,
}) => {
	await page.goto(
		`/#/broadcast?s=${encodeURIComponent("project=apparish machine=studio")}`,
	);
	const [body, send, confirm] = [
		page.getByLabel("Message to agents"),
		page.locator(".bc-send-btn"),
		page.getByRole("alertdialog", { name: "Confirm send" }),
	];
	await body.fill("First draft");
	await send.click();
	await expect(confirm).toBeVisible();
	await page.getByRole("button", { name: /^Delivery: / }).click();
	await page
		.getByRole(isPhone() ? "menuitem" : "menuitemradio", { name: "Don't wake" })
		.click();
	await expect(confirm).toHaveCount(0);

	const [waiting, release] = [
		Promise.withResolvers<void>(),
		Promise.withResolvers<void>(),
	];
	let sends = 0;
	await page.route("**/api/v1/send", async (route) => {
		if (!route.request().postDataJSON().dryRun) {
			sends++;
			return route.continue();
		}
		waiting.resolve();
		await release.promise;
		return route.fulfill({
			json: {
				dryRun: true,
				count: 1,
				machines: 1,
				resolveToken: "old",
				breakdown: [{ machineId: "studio", machine: "studio", count: 1 }],
				totals: {},
				preview: [],
			},
		});
	});
	await send.click();
	await waiting.promise;
	await body.fill("New draft");
	await expect(send).toBeEnabled();
	const response = page.waitForResponse("**/api/v1/send");
	release.resolve();
	await (await response).finished();
	await page.evaluate(
		() =>
			new Promise<void>((done) =>
				requestAnimationFrame(() => requestAnimationFrame(() => done())),
			),
	);
	expect(sends).toBe(0);
	await expect(confirm).toHaveCount(0);
});

test("saved broadcast pages recipients, persists selection across reload, and opens sent results", async ({
	page,
	request,
}) => {
	// Two reloads and a send: more than 30 s on a slow iOS runner.
	test.setTimeout(60_000);
	const phone = isPhone();
	if (phone) await page.setViewportSize({ width: 320, height: 680 });
	const [target, second] = [
		await agentId(request, "name=apparish-auth"),
		await agentId(request, "name=codex@apparish"),
	];
	let sent = 0;
	const cursors: (string | null)[] = [];
	page.on("request", (req) => {
		if (req.method() === "POST" && req.url().endsWith("/send")) sent++;
	});
	await page.route("**/messages/report-routed/receipts*", (route) => {
		const cursor = new URL(route.request().url()).searchParams.get("cursor");
		cursors.push(cursor);
		const row = cursor
			? {
					agentId: second,
					agentName: "Billing",
					machine: "laptop",
					state: "held",
				}
			: {
					agentId: target,
					agentName: "Auth",
					reply: "Verified the migration",
					machine: "studio",
					state: "replied",
				};
		return route.fulfill({
			json: {
				message: { id: "report-routed", body: "Review the migration" },
				total: 2,
				totals: { replied: 1, held: 1 },
				items: [row],
				replies: [],
				nextCursor: cursor ? null : "page-two",
			},
		});
	});
	await page.goto("/#/broadcast-results/report-routed");
	await expect(
		page.getByText("Review the migration", { exact: true }),
	).toBeVisible();
	// The phone loads the next page when the end of the list comes into view.
	const loadMore = async () => {
		if (!phone) await page.getByRole("button", { name: "Load more" }).click();
		await expect(page.getByText("Billing", { exact: true })).toBeVisible();
	};
	await loadMore();
	// No browser checkboxes on the phone: rows become checkboxes in Select mode.
	if (phone) {
		await expect(page.locator(".br-phone input[type=checkbox]")).toHaveCount(0);
		await expect(
			page.getByRole("button", { name: "Follow up with all who replied" }),
		).toBeVisible();
		await page.getByRole("button", { name: "Select", exact: true }).click();
	}
	const billing = page.getByRole("checkbox", { name: /Billing/ });
	await page.getByRole("radio", { name: /^Replied/ }).click();
	await expect(billing).toHaveCount(0);
	await expect(page.getByText("Verified the migration")).toBeVisible();
	await page.getByRole("radio", { name: /^All/ }).click();
	if (!phone) {
		await expect(page.getByRole("radio", { name: "Waiting 1" })).toBeVisible();
		await page.getByRole("checkbox", { name: "Select all shown" }).check();
		await expect(
			page.getByRole("button", { name: "Write follow-up to 2" }),
		).toBeVisible();
		await page.getByRole("checkbox", { name: "Select all shown" }).uncheck();
	}
	await billing.check();
	expect(cursors).toContain("page-two");
	await page.reload();
	await loadMore();
	await expect(billing).toBeChecked();
	await expectNoHorizontalOverflow(page);
	await page.getByRole("button", { name: "Write follow-up to 1" }).click();
	await expect(
		phone
			? page.getByTestId("ids-page")
			: page.getByRole("heading", { name: "Message 1 selected agent" }),
	).toBeVisible();
	expect(
		new URLSearchParams(new URL(page.url()).hash.split("?")[1]).get("ids"),
	).toBe(second);
	expect(sent).toBe(0);

	await page.goto("/#/broadcast?s=name%3Dapparish-auth");
	await page.getByLabel("Message to agents").fill("Check the receipt report");
	await page.getByRole("button", { name: /^Send to 1/ }).click();
	await page
		.getByRole("link", { name: "View recipients and follow up" })
		.click();
	await expect(
		page.getByText("Check the receipt report", { exact: true }),
	).toBeVisible();
	await page.reload();
	await expect(
		page.getByText("Check the receipt report", { exact: true }),
	).toBeVisible();
});

test("a message that is gone offers a new message, not a retry", async ({
	page,
	errors,
}) => {
	await page.route("**/messages/gone-one/receipts*", (route) =>
		route.fulfill({
			status: 404,
			json: { error: { code: "not_found", message: "message not found" } },
		}),
	);
	await page.goto("/#/broadcast-results/gone-one");
	await expect(
		page.getByText("This message is no longer available."),
	).toBeVisible();
	await expect(page.getByRole("link", { name: "New message" })).toBeVisible();
	await expect(page.getByRole("button", { name: "Try again" })).toHaveCount(0);
	// The 404 this test serves is the only console error allowed here.
	expect(errors.filter((e) => !/Failed to load resource/.test(e))).toEqual([]);
	errors.length = 0;
});

test("the phone sheet does not show the filter text", async ({ page }) => {
	await page.goto(`/#/broadcast?s=${encodeURIComponent("project=apparish")}`);
	await expect(page.getByTestId("match-count")).toBeVisible();
	await expect(
		page.getByRole("button", { name: "Edit filter as text" }),
	).toHaveCount(isPhone() ? 0 : 1);
	await expectNoHorizontalOverflow(page);
});

test("loaded recipients after the first page get later replies", async ({
	page,
	request,
}) => {
	const second = await agentId(request, "name=codex@apparish");
	let replied = false;
	await page.route("**/messages/report-late/receipts*", (route) => {
		const cursor = new URL(route.request().url()).searchParams.get("cursor");
		return route.fulfill({
			json: {
				message: { id: "report-late", body: "Review the migration" },
				total: 2,
				totals: replied ? { replied: 1, held: 1 } : { queued: 1, held: 1 },
				items: [
					cursor
						? {
								agentId: second,
								agentName: "Billing",
								machine: "laptop",
								state: replied ? "replied" : "queued",
								...(replied ? { reply: "Done with billing" } : {}),
							}
						: {
								agentId: "first",
								agentName: "Auth",
								machine: "studio",
								state: "held",
							},
				],
				replies: [],
				nextCursor: cursor ? null : "page-two",
			},
		});
	});
	await page.goto("/#/broadcast-results/report-late");
	if (!isPhone()) await page.getByRole("button", { name: "Load more" }).click();
	await expect(page.getByText("Billing", { exact: true })).toBeVisible();
	replied = true;
	// The page reads the live part again after it connects again.
	await mockPost(request, "restart");
	await expect(page.getByText("Done with billing")).toBeVisible({
		timeout: 20_000,
	});
});
