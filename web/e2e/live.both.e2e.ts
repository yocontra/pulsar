import type { Page } from "@playwright/test";
import { expect, ready, test } from "./fixtures.ts";
import {
	isPhone,
	mockPost,
	mockRealtime,
	refreshControls,
	topPage,
} from "./helpers.ts";

const view = (page: Page, name: string) =>
	isPhone() ? topPage(page) : page.getByRole("main", { name });
const go = (page: Page, hash: string) =>
	page.evaluate((h) => (location.hash = h), hash);

test.beforeEach(({ request }) => mockPost(request, "client-errors"));
test.afterEach(async ({ request }) => {
	await mockPost(request, "usage", { reset: true });
	await mockPost(request, "diagnostics", { reset: true });
	await mockRealtime(request, { action: "restore" });
});

test("Usage updates live and Diagnostics polls automatically with no refresh control", async ({
	page,
	request,
}) => {
	await ready(page);
	await go(page, "#/usage");
	const total = view(page, "Usage").getByTestId("usage-total");
	await expect(total).toHaveText(/^\$[\d,.]+$/);
	const before = await total.textContent();
	await mockRealtime(request, { action: "usage", scale: 3 });
	await expect(total).not.toHaveText(before ?? "");
	expect(await refreshControls(page)).toEqual([]);

	await page.clock.install();
	await go(page, "#/diagnostics");
	const studio = view(page, "Diagnostics").locator('[data-machine="studio"]');
	await expect(studio.locator(".diag-health")).toHaveText("1 note");
	await mockPost(request, "diagnostics", { problem: "daemon is out of date" });
	const fresh = page.waitForRequest((r) =>
		r.url().endsWith("/api/v1/diagnostics/studio?refresh=1"),
	);
	await mockRealtime(request, { action: "machines" });
	await fresh;
	await expect(studio).toContainText("daemon is out of date");
	await mockPost(request, "diagnostics", { problem: "harness is missing" });
	const again = page.waitForRequest((r) =>
		r.url().endsWith("/api/v1/diagnostics/studio?refresh=1"),
	);
	await page.clock.fastForward(61_000);
	await again;
	await expect(studio).toContainText("harness is missing");
	expect(await refreshControls(page)).toEqual([]);
});
