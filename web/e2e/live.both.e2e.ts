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

/**
 * Data stays live with no refresh control (web/src/data/live.ts): the
 * daemon's `usage`, `git` and `machines` notices (sent here by the mock's
 * realtime knobs, web/mock/server.ts) update Usage, an agent's git status,
 * PR card and files, and Diagnostics with no user action; and no screen
 * offers a refresh-style control.
 */

const view = (page: Page, name: string) =>
	isPhone() ? topPage(page) : page.getByRole("main", { name });

const go = (page: Page, hash: string) =>
	page.evaluate((h) => {
		location.hash = h;
	}, hash);

test.beforeEach(async ({ request }) => {
	await mockPost(request, "client-errors");
});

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
	const u = view(page, "Usage");
	const total = u.getByTestId("usage-total");
	await expect(total).toHaveText(/^\$[\d,.]+$/);
	const before = await total.textContent();
	await expect(u.getByRole("button", { name: /refresh/i })).toHaveCount(0);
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
	const v = view(page, "Diagnostics");
	const studio = v.locator('[data-machine="studio"]');
	await expect(studio.locator(".diag-health")).toHaveText("1 note");
	await expect(page.getByTestId("diag-checked")).toHaveText(
		/^Checked (now|\d+s ago)$/,
	);
	await expect(page.getByRole("button", { name: /check again/i })).toHaveCount(
		0,
	);
	await mockPost(request, "diagnostics", { problem: "daemon is out of date" });
	const fresh = page.waitForRequest((r) =>
		r.url().endsWith("/api/v1/diagnostics/studio?refresh=1"),
	);
	await mockRealtime(request, { action: "machines" });
	await fresh;
	await expect(studio.locator(".diag-health")).toHaveText("1 problem");
	await expect(studio).toContainText("daemon is out of date");
	await expect(studio.locator(".diag-check").first()).toBeVisible();
	await mockPost(request, "diagnostics", { problem: "harness is missing" });
	const again = page.waitForRequest((r) =>
		r.url().endsWith("/api/v1/diagnostics/studio?refresh=1"),
	);
	await page.clock.fastForward(61_000);
	await again;
	await expect(studio).toContainText("harness is missing");
	expect(await refreshControls(page)).toEqual([]);
});

test("no screen offers a refresh-style control", async ({ page, request }) => {
	const phone = isPhone();
	const id = await agentId(request, "name=apparish-auth");
	await ready(page);
	const hash = (h: string) => () => go(page, h);
	const screens: [string, () => Promise<unknown>][] = [
		["home", hash("#/")],
		["agent", hash(`#/a/${encodeURIComponent(id)}`)],
		["usage", hash("#/usage")],
		["diagnostics", hash("#/diagnostics")],
		["changes", hash(`#/changes/${encodeURIComponent(id)}`)],
		["files", hash(`#/file/${encodeURIComponent(id)}`)],
		[
			"settings",
			phone
				? hash("#/settings")
				: async () => {
						await ready(page);
						await page
							.getByRole("button", { name: "Settings", exact: true })
							.click();
						await expect(
							page.getByRole("navigation", { name: "Settings sections" }),
						).toBeVisible();
					},
		],
	];
	const found: Record<string, string[]> = {};
	for (const [name, open] of screens) {
		await open();
		await page.waitForTimeout(800);
		const bad = await refreshControls(page);
		if (bad.length) found[name] = bad;
	}
	expect(found).toEqual({});
});

const split = (page: Page) => page.getByRole("group", { name: "Git actions" });
const gitWatched = (page: Page, id: string) =>
	page.waitForResponse((r) => {
		const req = r.request();
		if (req.method() !== "PUT" || !r.url().includes("/subscriptions/"))
			return false;
		const git = (JSON.parse(req.postData() ?? "{}") as { git?: string[] }).git;
		return r.ok() && !!git?.includes(id);
	});

test.describe("git stays live", () => {
	test("git status updates on a git notice for the watched agent", async ({
		page,
		request,
		context,
	}) => {
		test.skip(isPhone(), "desktop only");
		const id = await agentId(
			request,
			"name=codex@apparish branch=feat/billing",
		);
		await page.goto(`${localhostBase()}/`);
		await withPasskey(page, request, context);
		const watched = gitWatched(page, id);
		await page.goto(`${localhostBase()}/#/a/${encodeURIComponent(id)}`);
		await expect(
			split(page).getByRole("button", { name: "Push & create PR" }),
		).toBeVisible();
		await watched;
		await mockRealtime(request, {
			action: "git",
			id,
			set: { behind: 3, ahead: 0 },
		});
		const push = split(page).getByRole("button", { name: "Push" });
		await expect(push).toHaveAttribute("aria-disabled", "true", {
			timeout: 5000,
		});
	});

	test("the open PR card reads again on a git notice", async ({
		page,
		request,
		context,
	}) => {
		test.skip(isPhone(), "desktop only");
		const id = await agentId(request, "name=apparish-auth");
		await page.goto(`${localhostBase()}/`);
		await withPasskey(page, request, context);
		await page.goto(`${localhostBase()}/#/a/${encodeURIComponent(id)}`);
		await page
			.locator(".session-header")
			.getByRole("button", { name: /^PR #1402/ })
			.click();
		const card = page.getByRole("dialog", { name: "Pull request" });
		await expect(card).toBeVisible();
		const reread = page.waitForRequest(
			(r) => r.url().includes(`/agents/${encodeURIComponent(id)}/git/pr`),
			{ timeout: 5000 },
		);
		await mockRealtime(request, { action: "git", id, all: true });
		await reread;
	});

	test("the open file viewer reads again when the agent's worktree moves", async ({
		page,
		request,
	}) => {
		test.skip(isPhone(), "desktop only");
		const id = await agentId(request, "name=apparish-auth");
		const watched = gitWatched(page, id);
		await page.goto(
			`${localhostBase()}/#/file/${encodeURIComponent(id)}?path=src`,
		);
		await expect(page.getByRole("main", { name: "Files" })).toBeVisible();
		await watched;
		const reread = page.waitForRequest(
			(r) => r.url().includes(`/agents/${encodeURIComponent(id)}/files/`),
			{ timeout: 5000 },
		);
		await mockRealtime(request, {
			action: "changes",
			id,
			path: "src/auth/refresh.ts",
			line: "// edited",
		});
		await reread;
	});
});
