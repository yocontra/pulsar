import type { APIRequestContext, BrowserContext, Page } from "@playwright/test";
import {
	agentId,
	expect,
	localhostBase,
	openHeaderDetails,
	proveInSheet,
	test,
} from "./fixtures.ts";
import {
	allow409,
	expectToast,
	isPhone,
	mockPost,
	restoreMock,
	setupPlatformPasskey,
	skipWithoutWebAuthn,
} from "./helpers.ts";
import { contrastFailures } from "./ui-audit.ts";

const SEL: Record<string, string> = {
	"codex@apparish": "name=codex@apparish branch=feat/billing",
};

async function sheetNamed(page: Page, name: string) {
	await expect(page.getByRole("dialog", { name: "Git" })).toBeVisible();
	const s = page.getByTestId("git-sheet");
	await expect(s.getByRole("heading", { level: 2 })).toHaveText(name);
	return s;
}

async function openAgentGit(
	page: Page,
	request: APIRequestContext,
	context: BrowserContext,
	name: string,
	auth = true,
) {
	const id = await agentId(request, SEL[name] ?? `name=${name}`);
	if (auth) await setupPlatformPasskey(page, request, context);
	await page.goto(`${localhostBase()}/#/a/${encodeURIComponent(id)}`);
	if (isPhone()) {
		await page.getByRole("button", { name: /^Git: / }).click();
		return sheetNamed(page, "Git");
	}
	await expect(page.locator(".session-header h1")).toHaveText(name);
	return page.getByRole("group", { name: "Git actions" });
}

test.describe("git actions", () => {
	test.afterEach(({ request }) => restoreMock(request));

	test("commit & push, branch/PR creation, and Ask to fix", async ({
		page,
		request,
		context,
		browserName,
	}) => {
		const phone = isPhone();
		if (phone) skipWithoutWebAuthn(browserName);
		const host = await openAgentGit(page, request, context, "apparish-auth");
		await host.getByRole("button", { name: "Commit & push" }).click();
		const form = phone
			? await sheetNamed(page, "Commit changes")
			: page.getByRole("dialog", { name: "Commit changes" });
		if (!phone) {
			await expect(form.locator(".g-files-title")).toHaveText("7 files");
			await form.getByRole("button", { name: "Edit" }).click();
			await form.getByRole("checkbox", { name: "NOTES.md" }).uncheck();
			await expect(form.locator(".g-files-title")).toHaveText("6 of 7 files");
		}
		if (!phone) {
			let finish!: () => void;
			const delayed = new Promise<void>((resolve) => {
				finish = resolve;
			});
			await page.route(
				"**/git/suggest",
				async (route) => {
					await delayed;
					await route.fulfill({
						json: { source: "llm", message: "Stale draft" },
					});
				},
				{ times: 1 },
			);
			const pending = page.waitForRequest("**/git/suggest");
			await form.getByRole("button", { name: "Draft from changes" }).click();
			await pending;
			await form.locator(".g-textarea").fill("My own subject");
			finish();
			await expect(
				form.getByRole("button", { name: "Draft from changes" }),
			).toBeEnabled();
			await expect(form.locator(".g-textarea")).toHaveValue("My own subject");
		}
		await form.getByRole("button", { name: "Draft from changes" }).click();
		if (!phone) expect(await contrastFailures(page, ".g-commit *")).toEqual([]);
		await form.getByRole("button", { name: "Commit", exact: true }).click();
		await page
			.getByRole("alertdialog", { name: "apparish-auth is working" })
			.getByRole("button", { name: "Commit anyway" })
			.click();
		await proveInSheet(page);
		const progress = phone
			? (await sheetNamed(page, "Git")).locator(".g-progress")
			: page.locator(".g-progress");
		await expect(progress).toHaveText("Pushed to origin/fix-1378");

		if (!phone) {
			await page.route("**/git/suggest", (route) =>
				route.fulfill({
					json: {
						source: "llm",
						model: "Codex",
						title: "Tidy the session list",
						body: "Show newer sessions first.",
					},
				}),
			);
			const codex = await openAgentGit(
				page,
				request,
				context,
				"codex@apparish",
				false,
			);
			await codex.getByRole("button", { name: "Push & create PR" }).click();
			await page
				.getByRole("alertdialog", { name: "codex@apparish is working" })
				.getByRole("button", { name: "Push anyway" })
				.click();
			const review = page.getByRole("alertdialog", {
				name: "Review pull request",
			});
			await expect(review).toContainText("Tidy the session list");
			await review.getByRole("button", { name: "Create PR" }).click();
			await expect(
				progress.getByRole("link", { name: "Created PR #1500" }),
			).toBeVisible();
			await openAgentGit(page, request, context, "apparish-auth", false);
		}
		if (!phone) await openHeaderDetails(page);
		await (phone ? host : page.locator(".session-header"))
			.getByRole("button", { name: /^PR #1402/ })
			.click();
		const pr = phone
			? await sheetNamed(page, "Pull request")
			: page.getByRole("dialog", { name: "Pull request" });
		await expect(pr.getByRole("region", { name: "Checks" })).toContainText(
			"1 failing",
		);
		await pr.getByRole("button", { name: "Ask apparish-auth to fix" }).click();
		const ask = phone
			? await sheetNamed(page, "Ask apparish-auth to fix")
			: page.getByRole("dialog", { name: "Ask apparish-auth to fix" });
		await ask.getByRole("button", { name: "Send to apparish-auth" }).click();
		await expectToast(page, "Asked apparish-auth to fix");
	});

	test("disabled push, no-repo hiding, and protected main warning", async ({
		page,
		request,
		context,
		browserName,
		errors,
	}) => {
		const phone = isPhone();
		if (phone) skipWithoutWebAuthn(browserName);
		await mockPost(request, "git", {
			agent: "codex@apparish",
			set: { behind: 3, ahead: 0 },
		});
		await page.route("**/git/suggest", (route) =>
			route.fulfill({
				json: {
					source: "llm",
					model: "Codex",
					title: "Tidy the session list",
					body: "Show newer sessions first.",
				},
			}),
		);
		const codex = await openAgentGit(page, request, context, "codex@apparish");
		if (phone) {
			await expect(
				codex.getByRole("button", { name: "Push", exact: true }).first(),
			).toBeDisabled();
			await page.goto(
				`${localhostBase()}/#/a/${encodeURIComponent(await agentId(request, "name=omp@apparish"))}`,
			);
			const more = page.getByRole("button", { name: "More", exact: true });
			// The page of the other agent stays until the transition ends.
			await expect(more).toHaveCount(1);
			await more.click();
			await expect(
				page.getByRole("menuitem", { name: /^(Git$|Open branch|Issue #)/ }),
			).toHaveCount(0);
			return;
		}
		await expect(codex.getByRole("button", { name: "Push" })).toHaveAttribute(
			"aria-disabled",
			"true",
		);
		await page.goto(
			`${localhostBase()}/#/a/${encodeURIComponent(await agentId(request, "name=omp@apparish"))}`,
		);
		await expect(page.getByRole("group", { name: "Git actions" })).toHaveCount(
			0,
		);

		const id = await agentId(request, "name=omp-blocks");
		await mockPost(request, "realtime", {
			action: "changes",
			id,
			path: "README.md",
			line: "more",
		});
		await mockPost(request, "git", {
			agent: "omp-blocks",
			set: { branch: "main", upstream: "origin/main", pr: null },
			fail: {
				op: "push",
				code: "git_failed",
				message: "Push rejected: protected branch",
			},
		});
		const ompBlocks = await openAgentGit(
			page,
			request,
			context,
			"omp-blocks",
			false,
		);
		await ompBlocks.getByRole("button", { name: "Commit & push" }).click();
		const dialog = page.getByRole("dialog", { name: "Commit changes" });
		await expect(dialog.locator(".g-chip.warn")).toHaveText("Default branch");
		await dialog.getByLabel("Commit message").fill("Update the readme");
		await dialog.getByRole("button", { name: "Commit", exact: true }).click();
		await dialog.getByRole("button", { name: "Commit to main" }).click();
		await proveInSheet(page);
		await expectToast(page, "Push failed");
		allow409(errors);
	});

	test("a failed PR read and a cut file list are not shown as complete", async ({
		page,
		request,
		context,
		browserName,
	}) => {
		const phone = isPhone();
		if (phone) skipWithoutWebAuthn(browserName);
		let failed = true;
		await page.route("**/git/pr", async (route) => {
			if (!failed || route.request().method() !== "GET")
				return route.fallback();
			await route.fulfill({
				json: {
					agent: "a",
					pr: null,
					reason: "gh_error",
					message: "GitHub rate limit reached.",
					checks: [],
					review: null,
					comments: [],
				},
			});
		});
		await page.route("**/changes?*", async (route) => {
			const res = await route.fetch();
			const json = await res.json();
			await route.fulfill({
				response: res,
				json: { ...json, truncated: true, total: 612 },
			});
		});
		const host = await openAgentGit(page, request, context, "apparish-auth");
		await host.getByRole("button", { name: "Commit & push" }).click();
		const form = phone
			? await sheetNamed(page, "Commit changes")
			: page.getByRole("dialog", { name: "Commit changes" });
		await expect(form.locator(".g-files-title")).toHaveText("7 of 612 files");
		await expect(form).toContainText(
			"Only the files in this list are committed.",
		);
		await form.getByRole("button", { name: "Cancel" }).click();

		if (!phone) await openHeaderDetails(page);
		await (phone ? host : page.locator(".session-header"))
			.getByRole("button", { name: /^PR #1402/ })
			.click();
		const pr = phone
			? await sheetNamed(page, "Pull request")
			: page.getByRole("dialog", { name: "Pull request" });
		const checks = pr.getByRole("region", { name: "Checks" });
		await expect(checks).toContainText("GitHub rate limit reached.");
		await expect(pr).not.toContainText("No checks reported");
		await expect(pr).not.toContainText("Nothing to fix");
		failed = false;
		await checks.getByRole("button", { name: "Try again" }).click();
		await expect(checks).toContainText("1 failing");
	});
});
