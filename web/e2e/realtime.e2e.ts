import type { Browser } from "@e2e-dev/web";
import {
	agentId,
	allowError,
	describe,
	expect,
	ready,
	test,
} from "./fixtures.ts";
import { mockPost, mockRealtime } from "./helpers.ts";

const LIVE_MS = 2000;
async function openApparish(browser: Browser) {
	await ready(browser);
	const apparish = browser.locator('[data-node="m:studio/p:apparish"]');
	if ((await apparish.getAttribute("aria-expanded")) !== "true")
		await browser.locator('[data-node="m:studio/p:apparish"] .chev').click();
	await expect(
		browser.locator(".tree [data-agent]").filter({ hasText: "apparish-auth" }),
	).toBeVisible();
}

describe("realtime", () => {
	test.afterEach(({ request }) => mockRealtime(request, { action: "restore" }));

	test("tree status, new agent, needs-you badge, terminal prompt, and transcript stream live", async ({
		browser,
		request,
	}) => {
		const authId = await agentId(request, "name=apparish-auth");
		await mockRealtime(request, {
			action: "status",
			id: authId,
			status: "idle",
		});
		await openApparish(browser);
		const row = browser.locator(`.tree [data-agent="${authId}"]`);
		await expect(row).toHaveAttribute("aria-label", /, idle/, {
			timeout: LIVE_MS,
		});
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
		await expect(
			browser.locator(`.tree [data-agent="${addedId}"]`),
		).toBeVisible({ timeout: LIVE_MS });
		await browser.locator(`.tree [data-agent="${addedId}"]`).click();
		await expect(browser.locator(".d-session-head")).toContainText("Idle");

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
		await browser.goto(`/#/a/${encodeURIComponent(termId!)}`);
		const card = browser.locator("[data-terminal-card]");
		await expect(card).toContainText("The app's time to answer ran out.");
		await mockRealtime(request, { action: "terminal", id: termId! });
		await expect(card).toContainText("waiting in its terminal", {
			timeout: LIVE_MS,
		});
		await browser.goto("/#/needs");
		await expect(
			browser.locator(".needs-list .d-card-row").filter({ hasText: termName }),
		).toContainText("Answer in the terminal on studio");

		const codexId = await agentId(request, "name=codex@apparish");
		await browser.goto(`/#/a/${encodeURIComponent(codexId)}`);
		await expect(browser.locator(".transcript .ev").first()).toBeVisible();
		const text = `realtime line ${Date.now().toString(36)}`;
		await mockRealtime(request, { action: "transcript", id: codexId, text });
		await expect(browser.locator(".transcript")).toContainText(text, {
			timeout: LIVE_MS,
		});

		await browser.locator(".composer-input").fill("realtime receipt check");
		await browser.keyboard.press("ControlOrMeta+Enter");
		const note = browser.locator(".ds-delivery").last();
		await expect(note).toBeVisible();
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

		const hello = browser.waitForRequest((r) =>
			r.url.endsWith("/api/v1/hello"),
		);
		await browser.evaluate(() => {
			window.dispatchEvent(new Event("visibilitychange"));
			return null;
		});
		await hello;
	});
});

describe("realtime reconnect", () => {
	test("slow identity lookup retries REST and reconnects SSE cleanly", async ({
		browser,
		screen,
		request,
		errors,
	}) => {
		await mockPost(request, "identity", { count: 2 });
		await ready(browser);
		await expect(browser.locator("[data-failure]")).toHaveCount(0);
		await openApparish(browser);
		await mockPost(request, "identity", {
			count: 2,
			eventsOnly: true,
			drop: true,
		});
		const banner = screen
			.getByRole("status")
			.filter({ hasText: "Reconnecting" });
		await expect(banner).toBeVisible();
		await expect(banner).toHaveCount(0, { timeout: 10_000 });
		await mockRealtime(request, { action: "restore" });
		allowError(errors, /Failed to load resource|ERR_FAILED/);
	});
});
