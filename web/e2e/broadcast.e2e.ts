import type { AgentsPage } from "../src/api/types.ts";
import { agentId, allowError, expect, test } from "./fixtures.ts";
import {
	apiGet,
	expectNoHorizontalOverflow,
	withMockSession,
} from "./helpers.ts";

test("editing a broadcast retires its confirmation and late recipient check", async ({
	browser,
	screen,
}) => {
	await browser.goto(
		`/#/broadcast?s=${encodeURIComponent("project=apparish machine=studio")}`,
	);
	const [body, send, confirm] = [
		screen.getByLabel("Message to agents"),
		browser.locator(".bc-send-btn"),
		screen.getByRole("alertdialog", { name: "Confirm send" }),
	];
	await body.fill("First draft");
	await send.click();
	await expect(confirm).toBeVisible();
	await screen.getByRole("button", { name: /^Delivery: / }).click();
	await screen.getByRole("menuitemradio", { name: "Don't wake" }).click();
	await expect(confirm).toHaveCount(0);

	const [waiting, release] = [
		Promise.withResolvers<void>(),
		Promise.withResolvers<void>(),
	];
	let sends = 0;
	await browser.route("**/api/v1/send", async (route) => {
		if (!JSON.parse(route.request.postData ?? "{}").dryRun) {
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
	const response = browser.waitForResponse("**/api/v1/send");
	release.resolve();
	await response;
	await browser.evaluate(
		() =>
			new Promise<null>((done) =>
				requestAnimationFrame(() => requestAnimationFrame(() => done(null))),
			),
	);
	expect(sends).toBe(0);
	await expect(confirm).toHaveCount(0);
});

test("saved broadcast pages recipients, persists selection across reload, and opens sent results", async ({
	browser,
	screen,
	request,
}) => {
	test.setTimeout(60_000);
	const [target, second] = [
		await agentId(request, "name=apparish-auth"),
		await agentId(request, "name=codex@apparish"),
	];
	let sent = 0;
	const cursors: (string | null)[] = [];
	await browser.route("**/api/v1/send", async (r) => {
		if (r.request.method === "POST") sent++;
		await r.continue();
	});
	await browser.route("**/messages/report-routed/receipts*", (route) => {
		const cursor = new URL(route.request.url).searchParams.get("cursor");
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
			} as never,
		});
	});
	await browser.goto("/#/broadcast-results/report-routed");
	await expect(screen.getByText("Review the migration")).toBeVisible();
	const loadMore = async () => {
		await screen.getByRole("button", { name: "Load more" }).click();
		await expect(screen.getByText("Billing")).toBeVisible();
	};
	await loadMore();
	const billing = screen.getByRole("checkbox", { name: /Billing/ });
	await screen.getByRole("radio", { name: /^Replied/ }).click();
	await expect(billing).toHaveCount(0);
	await expect(screen.getByText("Verified the migration")).toBeVisible();
	await screen.getByRole("radio", { name: /^All/ }).click();
	await expect(screen.getByRole("radio", { name: "Waiting 1" })).toBeVisible();
	await screen.getByRole("checkbox", { name: "Select all shown" }).check();
	await expect(
		screen.getByRole("button", { name: "Write follow-up to 2" }),
	).toBeVisible();
	await screen.getByRole("checkbox", { name: "Select all shown" }).uncheck();
	await billing.check();
	expect(cursors).toContain("page-two");
	await browser.reload();
	await loadMore();
	await expect(billing).toBeChecked();
	await expectNoHorizontalOverflow(browser);
	await screen.getByRole("button", { name: "Write follow-up to 1" }).click();
	await expect(
		screen.getByRole("heading", { name: "Message 1 selected agent" }),
	).toBeVisible();
	expect(
		new URLSearchParams(new URL(await browser.url()).hash.split("?")[1]).get(
			"ids",
		),
	).toBe(second);
	expect(sent).toBe(0);

	await browser.goto("/#/broadcast?s=name%3Dapparish-auth");
	await screen.getByLabel("Message to agents").fill("Check the receipt report");
	await screen.getByRole("button", { name: /^Send to 1/ }).click();
	await screen
		.getByRole("link", { name: "View recipients and follow up" })
		.click();
	await expect(screen.getByText("Check the receipt report")).toBeVisible();
	await browser.reload();
	await expect(screen.getByText("Check the receipt report")).toBeVisible();
});

test("a failed broadcast shows its error after an edit, and Retry sends the first message", async ({
	browser,
	screen,
	request,
	errors,
}) => {
	await withMockSession(browser, request);
	await browser.evaluate(() => {
		location.hash = "#/broadcast?s=project%3Dapparish%20machine%3Dstudio";
		return null;
	});
	const sent: { body: string; clientId?: string }[] = [];
	const held = Promise.withResolvers<void>();
	await browser.route("**/api/v1/send", async (r) => {
		const body = JSON.parse(r.request.postData ?? "{}");
		if (body.dryRun) return r.fallback();
		sent.push(body);
		if (sent.length > 1) return r.fallback();
		await held.promise;
		await r.fulfill({ status: 500, json: { error: { message: "no" } } });
	});
	const field = browser.locator("#bc-body");
	await field.fill("first");
	await screen.getByRole("button", { name: /^Send to \d/ }).click();
	await screen
		.getByRole("alertdialog", { name: "Confirm send" })
		.getByRole("button", { name: /^Confirm send/ })
		.click();
	await expect.poll(() => sent.length).toBe(1);
	await field.fill("first, then edited");
	held.resolve();
	const error = browser.locator(".bc-error");
	await expect(error).toContainText("Couldn't send the message");
	await expect(error).toContainText("before your change");
	await expect(field).toHaveValue("first, then edited");
	await error.getByRole("button", { name: "Retry" }).click();
	await expect.poll(() => sent.length).toBe(2);
	expect(sent[1]).toMatchObject({ body: "first", clientId: sent[0]!.clientId });
	allowError(errors, /status of 500|\b500\b/);
});

test("a message that is gone offers a new message, not a retry", async ({
	browser,
	screen,
	errors,
}) => {
	await browser.route("**/messages/gone-one/receipts*", (route) =>
		route.fulfill({
			status: 404,
			json: { error: { code: "not_found", message: "message not found" } },
		}),
	);
	await browser.goto("/#/broadcast-results/gone-one");
	await expect(
		screen.getByText("This message is no longer available.", { exact: false }),
	).toBeVisible();
	await expect(screen.getByRole("link", { name: "New message" })).toBeVisible();
	await expect(screen.getByRole("button", { name: "Try again" })).toHaveCount(
		0,
	);
	allowError(errors, /Failed to load resource|404/);
});

test("the message stays when you remove one of its recipients", async ({
	browser,
	screen,
	request,
}) => {
	const { items } = await apiGet<AgentsPage>(
		request,
		"/api/v1/agents?selector=project%3Dapparish&limit=3",
	);
	const ids = items.map((a) => encodeURIComponent(a.id)).join(",");
	await browser.goto(`/#/ids?ids=${ids}`);
	const field = browser.locator(".composer-input");
	await field.fill("for all of you");
	await screen
		.getByRole("button", { name: /Remove .*from this message/ })
		.first()
		.click();
	await expect(screen.getByRole("heading", { level: 1 })).toContainText(
		"2 selected agents",
	);
	await expect(field).toHaveValue("for all of you");
});
