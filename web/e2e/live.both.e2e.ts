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

test("Usage updates live with no refresh control and Diagnostics polls automatically", async ({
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
	// The phone shows a machine's checks on its own page.
	await go(page, isPhone() ? "#/diagnostics/studio" : "#/diagnostics");
	const studio = view(page, "Diagnostics").locator('[data-machine="studio"]');
	await expect(studio.locator(".diag-health")).toHaveText("1 note");
	await mockPost(request, "diagnostics", { problem: "daemon is out of date" });
	const fresh = page.waitForRequest((r) =>
		r.url().endsWith("/api/v1/diagnostics/studio?refresh=1"),
	);
	await mockRealtime(request, { action: "machines" });
	await fresh;
	await expect(studio).toContainText("Daemon is out of date");
	await mockPost(request, "diagnostics", { problem: "harness is missing" });
	const again = page.waitForRequest((r) =>
		r.url().endsWith("/api/v1/diagnostics/studio?refresh=1"),
	);
	await page.clock.fastForward(61_000);
	await again;
	await expect(studio).toContainText("Harness is missing");
	// Diagnostics has one manual control: "Check again" runs the checks now.
	const asked = page.waitForRequest((r) =>
		r.url().endsWith("/api/v1/diagnostics/studio?refresh=1"),
	);
	await view(page, "Diagnostics")
		.getByTestId("diag-check-again")
		.first()
		.click();
	await asked;
	expect(new Set(await refreshControls(page))).toEqual(
		new Set(['label "Check again"']),
	);
});
