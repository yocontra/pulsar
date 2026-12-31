import type { Browser } from "@e2e-dev/web";
import type { APIRequest, Screen } from "e2e";
import {
	agentId,
	describe,
	expect,
	localhostBase,
	openHeaderDetails,
	proveInSheet,
	test,
} from "./fixtures.ts";
import {
	allow409,
	expectToast,
	isOk,
	isPhone,
	mockPost,
	restoreMock,
	setupPlatformPasskey,
} from "./helpers.ts";

const SEL: Record<string, string> = {
	"codex@apparish": "name=codex@apparish branch=feat/billing",
};

async function sheetNamed(screen: Screen, name: string) {
	await expect(screen.getByRole("dialog", { name: "Git" })).toBeVisible();
	const s = screen.getByTestId("git-sheet");
	await expect(s.getByRole("heading", { level: 2 })).toHaveText(name);
	return s;
}

async function openAgentGit(
	browser: Browser,
	screen: Screen,
	request: APIRequest,
	baseUrl: string,
	name: string,
	auth = true,
) {
	const id = await agentId(request, SEL[name] ?? `name=${name}`);
	if (auth) await setupPlatformPasskey(browser, request, baseUrl);
	await browser.goto(`${localhostBase(baseUrl)}/#/a/${encodeURIComponent(id)}`);
	if (await isPhone(browser)) {
		await screen.getByRole("button", { name: /^Git: / }).click();
		return sheetNamed(screen, "Git");
	}
	await expect(browser.locator(".session-header h1")).toHaveText(name);
	return screen.getByRole("group", { name: "Git actions" });
}

describe("git actions", () => {
	test.afterEach(({ request }) => restoreMock(request));

	test("commit & push, branch/PR creation, and Ask to fix", async ({
		browser,
		screen,
		request,
		app,
	}) => {
		const host = await openAgentGit(
			browser,
			screen,
			request,
			app.baseUrl,
			"apparish-auth",
		);
		const phone = await isPhone(browser);
		await host.getByRole("button", { name: "Commit & push" }).click();
		const form = phone
			? await sheetNamed(screen, "Commit changes")
			: screen.getByRole("dialog", { name: "Commit changes" });
		if (!phone) {
			await expect(browser.locator(".g-files-title")).toHaveText("7 files");
			await form.getByRole("button", { name: "Edit" }).click();
			await form.getByRole("checkbox", { name: "NOTES.md" }).uncheck();
			await expect(browser.locator(".g-files-title")).toHaveText(
				"6 of 7 files",
			);
			let finish!: () => void;
			const delayed = new Promise<void>((resolve) => {
				finish = resolve;
			});
			let called = 0;
			await browser.route("**/git/suggest", async (route) => {
				if (++called === 1) {
					await delayed;
					await route.fulfill({
						json: { source: "llm", message: "Stale draft" },
					});
					return;
				}
				await route.fallback();
			});
			const pending = browser.waitForRequest("**/git/suggest");
			await form.getByRole("button", { name: "Draft from changes" }).click();
			await pending;
			await browser.locator(".g-textarea").fill("My own subject");
			finish();
			await expect(
				form.getByRole("button", { name: "Draft from changes" }),
			).toBeEnabled();
			await expect(browser.locator(".g-textarea")).toHaveValue(
				"My own subject",
			);
		}
		await form.getByRole("button", { name: "Draft from changes" }).click();
		await form.getByRole("button", { name: "Commit" }).click();
		await screen
			.getByRole("alertdialog", { name: "apparish-auth is working" })
			.getByRole("button", { name: "Commit anyway" })
			.click();
		await proveInSheet(screen);
		const progress = browser.locator(".g-progress");
		await expect(progress).toHaveText("Pushed to origin/fix-1378");

		if (!phone) {
			await browser.route("**/git/suggest", (route) =>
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
				browser,
				screen,
				request,
				app.baseUrl,
				"codex@apparish",
				false,
			);
			await codex.getByRole("button", { name: "Push & create PR" }).click();
			await screen
				.getByRole("alertdialog", { name: "codex@apparish is working" })
				.getByRole("button", { name: "Push anyway" })
				.click();
			const review = screen.getByRole("alertdialog", {
				name: "Review pull request",
			});
			await expect(review).toContainText("Tidy the session list");
			await review.getByRole("button", { name: "Create PR" }).click();
			await expect(
				progress.getByRole("link", { name: "Created PR #1500" }),
			).toBeVisible();
			await openAgentGit(
				browser,
				screen,
				request,
				app.baseUrl,
				"apparish-auth",
				false,
			);
		}
		if (!phone) await openHeaderDetails(browser);
		await (phone ? host : browser.locator(".session-header"))
			.getByRole("button", { name: /^PR #1402/ })
			.click();
		const pr = phone
			? await sheetNamed(screen, "Pull request")
			: screen.getByRole("dialog", { name: "Pull request" });
		await expect(pr.getByRole("region", { name: "Checks" })).toContainText(
			"1 failing",
		);
		await pr.getByRole("button", { name: "Ask apparish-auth to fix" }).click();
		const ask = phone
			? await sheetNamed(screen, "Ask apparish-auth to fix")
			: screen.getByRole("dialog", { name: "Ask apparish-auth to fix" });
		await ask.getByRole("button", { name: "Send to apparish-auth" }).click();
		await expectToast(browser, "Asked apparish-auth to fix");
	});

	test("disabled push, no-repo hiding, and protected main warning", async ({
		browser,
		screen,
		request,
		app,
		errors,
	}) => {
		await mockPost(request, "git", {
			agent: "codex@apparish",
			set: { behind: 3, ahead: 0 },
		});
		const codex = await openAgentGit(
			browser,
			screen,
			request,
			app.baseUrl,
			"codex@apparish",
		);
		await expect(codex.getByRole("button", { name: "Push" })).toHaveAttribute(
			"aria-disabled",
			"true",
		);
		await browser.goto(
			`${localhostBase(app.baseUrl)}/#/a/${encodeURIComponent(await agentId(request, "name=omp@apparish"))}`,
		);
		await expect(
			screen.getByRole("group", { name: "Git actions" }),
		).toHaveCount(0);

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
			browser,
			screen,
			request,
			app.baseUrl,
			"omp-blocks",
			false,
		);
		await ompBlocks.getByRole("button", { name: "Commit & push" }).click();
		const dialog = screen.getByRole("dialog", { name: "Commit changes" });
		await expect(browser.locator(".g-chip.warn")).toHaveText("Default branch");
		await dialog.getByLabel("Commit message").fill("Update the readme");
		await dialog.getByRole("button", { name: "Commit" }).click();
		await dialog.getByRole("button", { name: "Commit to main" }).click();
		await proveInSheet(screen);
		await expectToast(browser, "Push failed");
		allow409(errors);
	});

	test("a failed PR read and a cut file list are not shown as complete", async ({
		browser,
		screen,
		request,
		app,
	}) => {
		let failed = true;
		await browser.route("**/git/pr", async (route) => {
			if (!failed || route.request.method !== "GET") return route.fallback();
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
		await browser.route("**/changes?*", async (route) => {
			const res = await route.fetch();
			const json = (await res.json()) as Record<string, unknown>;
			await route.fulfill({
				status: res.status,
				headers: res.headers,
				json: {
					...json,
					truncated: true,
					total: 612,
				} as never,
			});
		});
		const host = await openAgentGit(
			browser,
			screen,
			request,
			app.baseUrl,
			"apparish-auth",
		);
		await host.getByRole("button", { name: "Commit & push" }).click();
		const form = screen.getByRole("dialog", { name: "Commit changes" });
		await expect(browser.locator(".g-files-title")).toHaveText(
			"7 of 612 files",
		);
		await expect(form).toContainText(
			"Only the files in this list are committed.",
		);
		await form.getByRole("button", { name: "Cancel" }).click();

		await openHeaderDetails(browser);
		await browser
			.locator(".session-header")
			.getByRole("button", { name: /^PR #1402/ })
			.click();
		const pr = screen.getByRole("dialog", { name: "Pull request" });
		const checks = pr.getByRole("region", { name: "Checks" });
		await expect(checks).toContainText("GitHub rate limit reached.");
		await expect(pr).not.toContainText("No checks reported");
		await expect(pr).not.toContainText("Nothing to fix");
		failed = false;
		await checks.getByRole("button", { name: "Try again" }).click();
		await expect(checks).toContainText("1 failing");
	});

	test("PR merge with squash and linked worktree removal", async ({
		browser,
		screen,
		request,
		app,
	}) => {
		const id = await agentId(request, "name=apparish-auth");
		await setupPlatformPasskey(browser, request, app.baseUrl);
		await browser.goto(
			`${localhostBase(app.baseUrl)}/#/a/${encodeURIComponent(id)}`,
		);
		await openHeaderDetails(browser);
		await browser
			.locator(".session-header")
			.getByRole("button", { name: /^PR #1402/ })
			.click();
		const prHost = screen.getByRole("dialog", { name: "Pull request" });
		await prHost.getByRole("button", { name: "Merge…" }).click();
		const mergeRegion = prHost.getByRole("region", { name: "Merge options" });
		const phone = await isPhone(browser);
		await mergeRegion.getByLabel("Method").selectOption({ value: "squash" });
		await mergeRegion.getByLabel("Remove linked worktree").check();
		if (!phone) {
			await browser.route("**/git/merge", async (r) => {
				const res = await r.fetch();
				if (!isOk(res))
					return r.fulfill({
						status: res.status,
						headers: res.headers,
						body: await res.text(),
					});
				const json = (await res.json()) as Record<string, unknown>;
				await r.fulfill({
					status: res.status,
					headers: res.headers,
					json: {
						...json,
						worktreeRemoved: false,
						problem: "The worktree is still there: it is locked",
					} as never,
				});
			});
		}
		await mergeRegion.getByRole("button", { name: "Confirm merge" }).click();
		await proveInSheet(screen);
		await expectToast(browser, /Merged PR #1402/);
		if (!phone) await expectToast(browser, /still there: it is locked/);
	});
});
