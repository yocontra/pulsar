import type { APIRequestContext, Page } from "@playwright/test";
import { agentId, expect, ready, test } from "./fixtures.ts";
import { mockPost, mockRealtime } from "./helpers.ts";

const LIVE_MS = 1000;
const change = mockRealtime;
const settle = (page: Page) => page.waitForTimeout(700);

async function openApparish(page: Page) {
	await ready(page);
	const apparish = page.locator('[data-node="m:studio/p:apparish"]');
	if ((await apparish.getAttribute("aria-expanded")) !== "true")
		await apparish.locator(".chev").click();
	await expect(
		page.locator(".tree [data-agent]", { hasText: "apparish-auth" }),
	).toBeVisible();
}

test.describe("realtime", () => {
	test.afterAll(async ({ request }) => {
		await change(request, { action: "restore" });
	});

	test("tree status, new agent, needs-you badge, and idle label update live", async ({
		page,
		request,
	}) => {
		const id = await agentId(request, "name=apparish-auth");
		await change(request, { action: "status", id, status: "idle" });
		await openApparish(page);
		const row = page.locator(`.tree [data-agent="${id}"]`);
		await settle(page);
		await change(request, { action: "status", id, status: "busy" });
		await expect(row).toHaveAttribute("aria-label", /, busy/, {
			timeout: LIVE_MS,
		});
		await change(request, { action: "needs-you", id });
		await expect(row).toHaveAttribute("aria-label", /needs approval/, {
			timeout: LIVE_MS,
		});

		const name = `rt-new-${Date.now().toString(36)}`;
		const { id: addedId } = await change(request, {
			action: "add-agent",
			name,
			machine: "studio",
			project: "apparish",
		});
		const added = page.locator(`.tree [data-agent="${addedId}"]`);
		await expect(added).toBeVisible({ timeout: LIVE_MS });
		await added.click();
		await expect(page.locator(".d-session-head")).toContainText("Idle");
		await expect(page.locator(".d-session-head")).not.toHaveText(
			/\b(idle|working)( for)? 0s\b/i,
		);
	});

	test("terminal-only prompt stays read-only across live updates and Needs You", async ({
		page,
		request,
	}) => {
		const name = `rt-term-${Date.now().toString(36)}`;
		const { id } = await change(request, {
			action: "add-agent",
			name,
			machine: "studio",
			project: "apparish",
		});
		await change(request, { action: "terminal", id: id!, expired: true });
		await ready(page);
		await page.goto(`/#/a/${encodeURIComponent(id!)}`);
		const card = page.locator("[data-terminal-card]");
		await expect(card).toContainText("The app's time to answer ran out.");
		await expect(card.getByRole("button")).toHaveText(["Copy command"]);
		await settle(page);
		await change(request, { action: "terminal", id: id! });
		await expect(card).toContainText("waiting in its terminal", {
			timeout: LIVE_MS,
		});
		await page.goto("/#/needs");
		await expect(
			page.locator(".needs-list .d-card-row", { hasText: name }),
		).toContainText("Answer in the terminal on studio");
	});

	test("transcript lines and receipts stream live; visibilitychange refetches", async ({
		page,
		request,
	}) => {
		await openApparish(page);
		await page
			.locator(".tree [data-agent]", { hasText: "codex@apparish" })
			.first()
			.click();
		await expect(page.locator(".transcript .ev:visible").first()).toBeVisible();
		const text = `realtime line ${Date.now().toString(36)}`;
		const id = await agentId(request, "name=codex@apparish");
		await change(request, { action: "transcript", id, text });
		await expect(page.locator(".transcript")).toContainText(text, {
			timeout: LIVE_MS,
		});

		await page.locator(".composer-input").fill("realtime receipt check");
		await page.keyboard.press("ControlOrMeta+Enter");
		const note = page.locator(".ds-delivery").last();
		await settle(page);
		await change(request, {
			action: "receipt",
			state: "nacked",
			detail: "Delivery unknown: provider disconnected.",
		});
		await expect(note).toHaveText("Delivery unknown", { timeout: LIVE_MS });
		await change(request, {
			action: "receipt",
			state: "replied",
			reply: `rt-${Date.now().toString(36)}`,
		});
		await expect(note).toHaveText("Replied", { timeout: LIVE_MS });

		let hellos = 0;
		page.on("request", (r) => {
			if (r.url().endsWith("/api/v1/hello")) hellos++;
		});
		await page.evaluate(() =>
			window.dispatchEvent(new Event("visibilitychange")),
		);
		await expect.poll(() => hellos, { timeout: LIVE_MS }).toBeGreaterThan(0);
	});
});

test.describe("slow identity lookup (503 identity_unavailable)", () => {
	const outage = (request: APIRequestContext, body: object) =>
		mockPost(request, "identity", body);

	test("REST retries quietly and SSE shows Reconnecting… until live again", async ({
		page,
		request,
		errors,
	}) => {
		await outage(request, { count: 2 });
		await ready(page);
		await expect(page.locator("[data-failure]")).toHaveCount(0);

		await openApparish(page);
		await settle(page);
		await outage(request, { count: 2, eventsOnly: true, drop: true });
		await expect(
			page.getByRole("status").filter({ hasText: "Reconnecting" }),
		).toBeVisible();
		await expect(
			page.getByRole("status").filter({ hasText: "Reconnecting" }),
		).toHaveCount(0, { timeout: 10_000 });
		await change(request, { action: "restore" });
		errors.splice(
			0,
			errors.length,
			...errors.filter((e) => !/Failed to load resource/.test(e)),
		);
	});
});
