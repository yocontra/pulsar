import { agentId, expect, test } from "./fixtures.ts";
import { expectNoHorizontalOverflow, isPhone } from "./helpers.ts";

test("editing a broadcast retires its confirmation and late recipient check", async ({
	page,
}) => {
	await page.goto(
		`/#/broadcast?s=${encodeURIComponent("project=apparish machine=studio")}`,
	);
	const body = page.getByLabel("Broadcast message");
	const send = page.locator(".bc-send-btn");
	await body.fill("First draft");
	await send.click();
	const confirm = page.getByRole("alertdialog", { name: "Confirm send" });
	await expect(confirm).toBeVisible();
	await page.getByRole("radio", { name: "Next turn" }).click();
	await expect(confirm).toHaveCount(0);
	await expect(send).toBeEnabled();

	await send.click();
	await expect(confirm).toBeVisible();
	await page.getByRole("button", { name: "Edit selector" }).click();
	await page.getByLabel("Selector", { exact: true }).fill("name=apparish-auth");
	await expect(confirm).toHaveCount(0);
	await expect(send).toHaveText(/Send to 1(?:\D|$)/);

	const waiting = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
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
	await expect(body).toHaveValue("New draft");
});

test("both broadcast receipt views show replies while the event stream is down", async ({
	page,
}) => {
	await page.route("**/api/v1/events", (route) =>
		route.fulfill({
			contentType: "text/event-stream",
			body: ": closing\n\n",
		}),
	);
	let replied = false;
	await page.route("**/messages/*/receipts*", async (route) => {
		const response = await route.fetch();
		const data = await response.json();
		const row = data.items[0];
		if (row) {
			row.state = replied ? "replied" : "queued";
			row.reply = replied ? "Confirmed in polling" : null;
			data.totals = { [row.state]: 1 };
		}
		await route.fulfill({ json: data });
	});
	await page.goto("/#/broadcast?s=name%3Dapparish-auth");
	await page.getByLabel("Broadcast message").fill("Verify receipt");
	await page.locator(".bc-send-btn").click();
	const board = page.locator(".bc-results .bc-map");
	await expect(board).toContainText("studio");
	replied = true;
	await expect(page.locator(".bc-results .bc-legend")).toContainText(
		/1 replied/i,
		{ timeout: 10_000 },
	);
	await expect(page.locator(".bc-replies")).toContainText(
		"Confirmed in polling",
	);
});

test("a saved broadcast pages recipients and follows up only with the selected subset after reload", async ({
	page,
	request,
}) => {
	const phone = isPhone();
	if (phone) await page.setViewportSize({ width: 320, height: 680 });
	const target = await agentId(request, "name=apparish-auth");
	const second = await agentId(request, "name=codex@apparish");
	let sent = 0;
	const cursors: (string | null)[] = [];
	page.on("request", (req) => {
		if (req.method() === "POST" && req.url().endsWith("/send")) sent++;
	});
	await page.route("**/messages/report-one/receipts*", (route) => {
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
					machine: "studio",
					state: "read",
				};
		return route.fulfill({
			json: {
				message: { id: "report-one", body: "Review the migration" },
				total: 2,
				totals: { read: 1, held: 1 },
				items: [row],
				replies: [],
				nextCursor: cursor ? null : "page-two",
			},
		});
	});
	await page.goto("/#/broadcast-results/report-one");
	await expect(
		page.getByText("Review the migration", { exact: true }),
	).toBeVisible();
	await expect(page.getByRole("checkbox", { name: /Billing/ })).toHaveCount(0);
	await page.getByRole("button", { name: "Load more recipients" }).click();
	const billing = page.getByRole("checkbox", { name: /Billing/ });
	await billing.check();
	expect(cursors).toContain("page-two");
	await expect(
		page.getByRole("button", { name: "Load more recipients" }),
	).toHaveCount(0);
	await page.reload();
	await expect(
		page.getByRole("button", { name: "Write follow-up to 1" }),
	).toBeVisible();
	await page.getByRole("button", { name: "Load more recipients" }).click();
	await expect(billing).toBeChecked();
	await expect(page.getByRole("checkbox", { name: /Auth/ })).not.toBeChecked();
	await expectNoHorizontalOverflow(page);
	await page.getByRole("button", { name: "Write follow-up to 1" }).click();
	await expect(
		phone
			? page.getByTestId("ids-page")
			: page.getByRole("heading", { name: "Message 1 selected agent" }),
	).toBeVisible();
	const ids = new URLSearchParams(new URL(page.url()).hash.split("?")[1]).get(
		"ids",
	);
	expect(ids).toBe(second);
	expect(sent).toBe(0);
});

test("the actual Broadcast results link opens the sent broadcast on this device", async ({
	page,
}) => {
	const phone = isPhone();
	await page.goto("/#/broadcast?s=name%3Dapparish-auth");
	const field = page.getByLabel("Broadcast message");
	const message = "Check the receipt report link";
	await field.fill(message);
	await page.getByRole("button", { name: /^Send to 1/ }).click();
	const link = page.getByRole("link", {
		name: "View recipients and follow up",
	});
	await expect(link).toHaveAttribute("href", /#\/broadcast-results\/.+/);
	await link.click();
	await expect(page.getByText(message, { exact: true })).toBeVisible();
	await expect(
		page.getByRole("heading", { name: /Recipients.*1/ }),
	).toBeVisible();
	await expect(
		page.getByRole("checkbox", { name: /apparish-auth/i }),
	).toBeVisible();
	await page.reload();
	await expect(page.getByText(message, { exact: true })).toBeVisible();
	if (phone) {
		await page
			.getByRole("button", { name: "Back", exact: true })
			.last()
			.click();
		await expect(
			page.getByRole("button", { name: "Broadcast…", exact: true }),
		).toBeVisible();
	} else {
		await page.goBack();
		await expect(link).toBeVisible();
	}
});
