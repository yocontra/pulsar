import type { Page } from "@playwright/test";
import { agentId, expect, ready, test } from "./fixtures.ts";
import { mockPost, mockRealtime } from "./helpers.ts";

const LIVE_MS = 1000;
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
	test.afterAll(({ request }) => mockRealtime(request, { action: "restore" }));

	test("tree status, new agent, needs-you badge, terminal prompt, and transcript stream live", async ({
		page,
		request,
	}) => {
		const authId = await agentId(request, "name=apparish-auth");
		await mockRealtime(request, {
			action: "status",
			id: authId,
			status: "idle",
		});
		await openApparish(page);
		const row = page.locator(`.tree [data-agent="${authId}"]`);
		await settle(page);
		await mockRealtime(request, {
			action: "status",
			id: authId,
			status: "busy",
		});
		await expect(row).toHaveAttribute("aria-label", /, busy/, {
			timeout: LIVE_MS,
		});
		await mockRealtime(request, { action: "needs-you", id: authId });
		await expect(row).toHaveAttribute("aria-label", /needs approval/, {
			timeout: LIVE_MS,
		});

		const addedName = `rt-new-${Date.now().toString(36)}`;
		const { id: addedId } = await mockRealtime(request, {
			action: "add-agent",
			name: addedName,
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

		const termName = `rt-term-${Date.now().toString(36)}`;
		const { id: termId } = await mockRealtime(request, {
			action: "add-agent",
			name: termName,
			machine: "studio",
			project: "apparish",
		});
		await mockRealtime(request, {
			action: "terminal",
			id: termId!,
			expired: true,
		});
		await page.goto(`/#/a/${encodeURIComponent(termId!)}`);
		const card = page.locator("[data-terminal-card]");
		await expect(card).toContainText("The app's time to answer ran out.");
		await expect(card.getByRole("button")).toHaveText(["Copy command"]);
		await settle(page);
		await mockRealtime(request, { action: "terminal", id: termId! });
		await expect(card).toContainText("waiting in its terminal", {
			timeout: LIVE_MS,
		});
		await page.goto("/#/needs");
		await expect(
			page.locator(".needs-list .d-card-row", { hasText: termName }),
		).toContainText("Answer in the terminal on studio");

		await page.goto(
			`/#/a/${encodeURIComponent(await agentId(request, "name=codex@apparish"))}`,
		);
		await expect(page.locator(".transcript .ev:visible").first()).toBeVisible();
		const text = `realtime line ${Date.now().toString(36)}`;
		await mockRealtime(request, {
			action: "transcript",
			id: await agentId(request, "name=codex@apparish"),
			text,
		});
		await expect(page.locator(".transcript")).toContainText(text, {
			timeout: LIVE_MS,
		});

		await page.locator(".composer-input").fill("realtime receipt check");
		await page.keyboard.press("ControlOrMeta+Enter");
		const note = page.locator(".ds-delivery").last();
		await settle(page);
		await mockRealtime(request, {
			action: "receipt",
			state: "nacked",
			detail: "Delivery unknown: provider disconnected.",
		});
		await expect(note).toHaveText("Delivery unknown", { timeout: LIVE_MS });
		await mockRealtime(request, {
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

test("slow identity lookup retries REST and reconnects SSE cleanly", async ({
	page,
	request,
	errors,
}) => {
	await mockPost(request, "identity", { count: 2 });
	await ready(page);
	await expect(page.locator("[data-failure]")).toHaveCount(0);
	await openApparish(page);
	await settle(page);
	await mockPost(request, "identity", {
		count: 2,
		eventsOnly: true,
		drop: true,
	});
	const banner = page.getByRole("status").filter({ hasText: "Reconnecting" });
	await expect(banner).toBeVisible();
	await expect(banner).toHaveCount(0, { timeout: 10_000 });
	await mockRealtime(request, { action: "restore" });
	errors.splice(
		0,
		errors.length,
		...errors.filter((e) => !/Failed to load resource/.test(e)),
	);
});
