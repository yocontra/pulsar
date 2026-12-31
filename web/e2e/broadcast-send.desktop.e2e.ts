import type { AgentsPage } from "../src/api/types.ts";
import { expect, test } from "./fixtures.ts";
import { apiGet, withMockSession } from "./helpers.ts";

test("a failed broadcast shows its error after an edit, and Retry sends the first message", async ({
	page,
	request,
	errors,
}) => {
	await withMockSession(page, request);
	await page.evaluate(() => {
		location.hash = "#/broadcast?s=project%3Dapparish%20machine%3Dstudio";
	});
	const sent: { body: string; clientId?: string }[] = [];
	let release = () => {};
	const held = new Promise<void>((r) => {
		release = r;
	});
	await page.route("**/api/v1/send", async (r) => {
		const body = r.request().postDataJSON();
		if (body.dryRun) return r.fallback();
		sent.push(body);
		if (sent.length > 1) return r.fallback();
		await held;
		await r.fulfill({ status: 500, json: { error: { message: "no" } } });
	});
	const field = page.locator("#bc-body");
	await field.fill("first");
	await page.getByRole("button", { name: /^Send to \d/ }).click();
	await page
		.getByRole("alertdialog", { name: "Confirm send" })
		.getByRole("button", { name: /^Confirm send/ })
		.click();
	await expect.poll(() => sent.length).toBe(1);
	await field.fill("first, then edited");
	release();
	const error = page.locator(".bc-error");
	await expect(error).toContainText("Couldn't send the message");
	await expect(error).toContainText("before your change");
	await expect(field).toHaveValue("first, then edited");
	await error.getByRole("button", { name: "Retry" }).click();
	await expect.poll(() => sent.length).toBe(2);
	expect(sent[1]).toMatchObject({ body: "first", clientId: sent[0]!.clientId });
	errors.splice(
		0,
		errors.length,
		...errors.filter((e) => !/status of 500/.test(e)),
	);
});

test("the machine cards of a large broadcast count every recipient", async ({
	page,
	errors,
}) => {
	const row = (i: number) => ({
		messageId: "big",
		agentId: `m${i % 2}/a${i}`,
		agentName: `agent-${i}`,
		machine: i < 100 ? "studio" : "attic",
		state: "failed",
		detail: null,
		updatedAt: 1,
	});
	await page.route("**/api/v1/messages/big/receipts*", (r) => {
		const from = Number(new URL(r.request().url()).searchParams.get("cursor"));
		return r.fulfill({
			json: {
				message: { id: "big" },
				totals: { failed: 150 },
				total: 150,
				replies: [],
				items: Array.from({ length: from ? 50 : 100 }, (_, i) => row(from + i)),
				nextCursor: from ? null : "100",
			},
		});
	});
	await page.addInitScript(() => {
		sessionStorage.setItem(
			"pulsar.broadcast:*",
			JSON.stringify({
				selector: "*",
				body: "hi",
				priority: "normal",
				expectReply: true,
				sent: {
					id: "big",
					total: 150,
					req: { to: "*", body: "hi", expectReply: true },
				},
			}),
		);
	});
	await page.goto("/#/broadcast");
	const cards = page.getByRole("region", { name: "Delivery" });
	await expect(cards.locator(".bc-card", { hasText: "studio" })).toContainText(
		"100",
	);
	await expect(cards.locator(".bc-card", { hasText: "attic" })).toContainText(
		"50",
	);
	await expect(
		page.getByRole("button", { name: "Retry 150 failed" }),
	).toBeVisible();
	await page.getByRole("button", { name: "Message 150 non-repliers" }).click();
	await expect(page.getByRole("heading", { level: 1 })).toContainText(
		"150 selected agents",
	);
	// The mock does not know these agents.
	errors.splice(
		0,
		errors.length,
		...errors.filter((e) => !/status of 404/.test(e)),
	);
});

test("a late count for an old filter does not replace the new audience", async ({
	page,
}) => {
	let release = () => {};
	const held = new Promise<void>((r) => {
		release = r;
	});
	let studio = 0;
	let lateDone = false;
	await page.route("**/api/v1/agents?*", async (r) => {
		const q = new URL(r.request().url()).searchParams;
		if (
			q.get("sort") !== "attention" ||
			!q.get("selector")?.includes("machine")
		)
			return r.fallback();
		const res = await r.fetch();
		const body: AgentsPage = await res.json();
		if (q.get("selector")!.includes("studio")) {
			studio++;
			// The first answer has an old count, so the live count loads it again.
			if (studio === 1) body.total += 1;
			else {
				await held;
				body.total = 999;
				await r.fulfill({ response: res, json: body }).catch(() => {});
				lateDone = true;
				return;
			}
		}
		await r.fulfill({ response: res, json: body });
	});
	await page.goto("/#/broadcast?s=machine%3Dstudio");
	await expect.poll(() => studio, { timeout: 15_000 }).toBeGreaterThan(1);
	await page.getByRole("button", { name: "Remove machine" }).click();
	const count = page.getByTestId("match-count");
	await expect(count).toContainText(/on [2-9]\d* machines|on \d\d+ machines/);
	const now = await count.textContent();
	release();
	await expect.poll(() => lateDone).toBe(true);
	await page.waitForTimeout(300);
	await expect(count).toHaveText(now!);
});

test("the message stays when you remove one of its recipients", async ({
	page,
	request,
}) => {
	const { items } = await apiGet<AgentsPage>(
		request,
		"/api/v1/agents?selector=project%3Dapparish&limit=3",
	);
	const ids = items.map((a) => encodeURIComponent(a.id)).join(",");
	await page.goto(`/#/ids?ids=${ids}`);
	const field = page.locator(".composer-input");
	await field.fill("for all of you");
	await page
		.getByRole("button", { name: /Remove .*from this message/ })
		.first()
		.click();
	await expect(page.getByRole("heading", { level: 1 })).toContainText(
		"2 selected agents",
	);
	await expect(field).toHaveValue("for all of you");
});
