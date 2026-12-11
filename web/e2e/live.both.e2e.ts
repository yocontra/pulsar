import type { Page } from "@playwright/test";
import {
	agentId,
	expect,
	localhostBase,
	ready,
	test,
	withPasskey,
} from "./fixtures.ts";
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
	page.evaluate((h) => {
		location.hash = h;
	}, hash);

test.beforeEach(({ request }) => mockPost(request, "client-errors"));
test.afterEach(async ({ request }) => {
	await mockPost(request, "usage", { reset: true });
	await mockPost(request, "diagnostics", { reset: true });
	await mockRealtime(request, { action: "restore" });
});

test("Usage updates on a usage notice, with no refresh control", async ({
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
});

test("Diagnostics checks again on its own and says when it last checked", async ({
	page,
	request,
}) => {
	await page.clock.install();
	await ready(page);
	await go(page, "#/diagnostics");
	const studio = view(page, "Diagnostics").locator('[data-machine="studio"]');
	await expect(studio.locator(".diag-health")).toHaveText("1 note");
	await expect(page.getByTestId("diag-checked")).toHaveText(
		/^Checked (now|\d+s ago)$/,
	);
	await mockPost(request, "diagnostics", { problem: "daemon is out of date" });
	const fresh = page.waitForRequest((r) =>
		r.url().endsWith("/api/v1/diagnostics/studio?refresh=1"),
	);
	await mockRealtime(request, { action: "machines" });
	await fresh;
	await expect(studio.locator(".diag-health")).toHaveText("1 problem");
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

test("git status updates on a git notice for the watched agent", async ({
	page,
	request,
	context,
}) => {
	test.skip(isPhone(), "desktop only");
	const id = await agentId(request, "name=codex@apparish branch=feat/billing");
	await page.goto(`${localhostBase()}/`);
	await withPasskey(page, request, context);
	const watched = page.waitForResponse((r) => {
		const req = r.request();
		if (req.method() !== "PUT" || !r.url().includes("/subscriptions/"))
			return false;
		const git = (JSON.parse(req.postData() ?? "{}") as { git?: string[] }).git;
		return r.ok() && !!git?.includes(id);
	});
	await page.goto(`${localhostBase()}/#/a/${encodeURIComponent(id)}`);
	const split = page.getByRole("group", { name: "Git actions" });
	await expect(
		split.getByRole("button", { name: "Push & create PR" }),
	).toBeVisible();
	await watched;
	await mockRealtime(request, {
		action: "git",
		id,
		set: { behind: 3, ahead: 0 },
	});
	await expect(split.getByRole("button", { name: "Push" })).toHaveAttribute(
		"aria-disabled",
		"true",
		{ timeout: 5000 },
	);
});
