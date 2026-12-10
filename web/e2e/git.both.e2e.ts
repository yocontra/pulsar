import type { APIRequestContext, BrowserContext, Page } from "@playwright/test";
import {
	agentId,
	expect,
	localhostBase,
	proveInSheet,
	resetPasskeys,
	test,
} from "./fixtures.ts";
import {
	allow409,
	apiGet,
	expectToast,
	isPhone,
	mockPost,
	restoreMock,
	setupPasskey,
	skipWithoutWebAuthn,
} from "./helpers.ts";
import { softAuthenticator } from "./soft-webauthn.ts";
import { contrastFailures } from "./ui-audit.ts";

/**
 * Git actions in the session header (desktop split button + dialog) and phone
 * git sheet (web/src/features/git): overview, commit form, PR card with
 * "Ask … to fix", disabled reasons, and acting proof (web/mock/git.ts).
 */

const SELECT: Record<string, string> = {
	"codex@apparish": "name=codex@apparish branch=feat/billing",
};

async function openDesktop(
	page: Page,
	request: APIRequestContext,
	context: BrowserContext,
	name: string,
	passkey = true,
) {
	const id = await agentId(request, SELECT[name] ?? `name=${name}`);
	if (passkey) await setupPasskey(page, request, context);
	await page.goto(`${localhostBase()}/#/a/${encodeURIComponent(id)}`);
	await expect(page.locator(".session-header h1")).toHaveText(name);
	return id;
}

async function sheetNamed(page: Page, name: string) {
	await expect(page.getByRole("dialog", { name: "Git" })).toBeVisible();
	const sheet = page.getByTestId("git-sheet");
	await expect(sheet.getByRole("heading", { level: 2 })).toHaveText(name);
	return sheet;
}

async function sheetFor(
	page: Page,
	request: APIRequestContext,
	selector: string,
) {
	const id = await agentId(request, selector);
	await resetPasskeys(request);
	await softAuthenticator(page);
	await page.goto(`${localhostBase()}/#/a/${encodeURIComponent(id)}`);
	await page.getByRole("button", { name: /^Git: / }).click();
	return sheetNamed(page, "Git");
}

const split = (page: Page) => page.getByRole("group", { name: "Git actions" });
const status = (page: Page) => page.locator(".g-progress");

test.describe("git actions", () => {
	test.afterEach(async ({ request }) => {
		await restoreMock(request);
	});

	test("commit & push: dialog/sheet, draft, busy confirm, Prove Human, progress", async ({
		page,
		request,
		context,
		browserName,
	}) => {
		const phone = isPhone();
		if (phone) {
			skipWithoutWebAuthn(browserName);
			const sheet = await sheetFor(page, request, "name=apparish-auth");
			const rows = sheet.locator(".g-rows");
			await expect(rows).toContainText("fix-1378");
			await expect(rows).toContainText("7 files");
			await expect(rows).toContainText("Up to date with origin/fix-1378");
			await expect(
				rows.getByRole("button", { name: /PR #1402/ }),
			).toContainText("Open");
			expect(
				await contrastFailures(
					page,
					'[data-testid="git-sheet"] .p-sheet-frame *',
				),
			).toEqual([]);
			await sheet.getByRole("button", { name: "Commit & push" }).click();
			const form = await sheetNamed(page, "Commit changes");
			const message = form.getByPlaceholder("Describe your changes…");
			await expect(form.locator(".g-file")).toHaveCount(7);
			await form.getByRole("button", { name: "Draft from changes" }).click();
			await expect(message).toHaveValue(/^Update /);
			await form.getByRole("button", { name: "Commit", exact: true }).click();
			await page
				.getByRole("alertdialog", { name: "apparish-auth is working" })
				.getByRole("button", { name: "Commit anyway" })
				.click();
			await proveInSheet(page);
			const sheet2 = await sheetNamed(page, "Git");
			await expect(sheet2.locator(".g-progress")).toHaveText(
				"Pushed to origin/fix-1378",
			);
			await expect(sheet2.locator(".g-rows")).toContainText("Clean");
			return;
		}

		await openDesktop(page, request, context, "apparish-auth");
		const head = page.locator(".session-header");
		await expect(head.locator(".g-head-stat")).toContainText("+");
		await expect(head.getByRole("button", { name: /^PR #1402/ })).toBeVisible();
		await split(page).getByRole("button", { name: "Commit & push" }).click();
		const dialog = page.getByRole("dialog", { name: "Commit changes" });
		await expect(dialog).toBeVisible();
		await expect(dialog.locator(".g-branch")).toHaveText("fix-1378");
		await expect(dialog.locator(".g-file")).toHaveCount(7);
		await expect(dialog.locator(".g-files-title")).toHaveText("7 files");
		const commit = dialog.getByRole("button", { name: "Commit", exact: true });
		await expect(commit).toBeDisabled();
		await expect(commit).toHaveAttribute("title", "Write a commit message.");
		await dialog.getByRole("button", { name: "Edit" }).click();
		await dialog.getByRole("checkbox", { name: "NOTES.md" }).uncheck();
		await expect(dialog.locator(".g-files-title")).toHaveText("6 of 7 files");
		await expect(
			dialog.locator(".g-file.excluded", { hasText: "NOTES.md" }),
		).toContainText("Excluded");
		await expect(
			dialog.getByRole("checkbox", { name: "Select all files" }),
		).toHaveJSProperty("indeterminate", true);
		await dialog.getByRole("button", { name: "Draft from changes" }).click();
		await expect(dialog.getByLabel("Commit message")).toHaveValue(/^Update /);
		expect(await contrastFailures(page, ".g-commit *")).toEqual([]);
		await commit.click();
		const busy = page.getByRole("alertdialog", {
			name: "apparish-auth is working",
		});
		await expect(busy).toBeVisible();
		await busy.getByRole("button", { name: "Commit anyway" }).click();
		await proveInSheet(page);
		await expect(status(page)).toHaveText("Pushed to origin/fix-1378");
		await expect(status(page)).toHaveAttribute("role", "status");
		await expect(page.getByRole("button", { name: /^Changes/ })).toContainText(
			"1",
		);
		await expect(split(page)).toBeVisible({ timeout: 10_000 });
		await expect(
			split(page).getByRole("button", { name: "Commit & push" }),
		).toBeVisible();
	});

	test("push & create PR on a working agent; the PR chip appears", async ({
		page,
		request,
		context,
	}) => {
		test.skip(isPhone(), "desktop only");
		await openDesktop(page, request, context, "codex@apparish");
		await split(page).getByRole("button", { name: "Push & create PR" }).click();
		await page
			.getByRole("alertdialog", { name: "codex@apparish is working" })
			.getByRole("button", { name: "Push anyway" })
			.click();
		await proveInSheet(page);
		await expect(
			status(page).getByRole("link", { name: "Created PR #1500" }),
		).toBeVisible();
		await expect(
			page
				.locator(".session-header")
				.getByRole("button", { name: /^PR #1500/ }),
		).toBeVisible();
	});

	test("commit on a new branch from the sheet", async ({
		page,
		browserName,
		request,
	}) => {
		test.skip(!isPhone(), "phone only");
		skipWithoutWebAuthn(browserName);
		const sheet = await sheetFor(page, request, "name=apparish-auth");
		await sheet.getByRole("button", { name: "Commit", exact: true }).click();
		const form = await sheetNamed(page, "Commit changes");
		await form.getByPlaceholder("Describe your changes…").fill("Fix the race");
		await form.getByRole("button", { name: "Commit on new branch" }).click();
		await expect(form.getByLabel("New branch")).toHaveValue(
			"pulsar/fix-the-race",
		);
		await form.getByRole("button", { name: "Commit on new branch" }).click();
		await page
			.getByRole("alertdialog", { name: "apparish-auth is working" })
			.getByRole("button", { name: "Commit anyway" })
			.click();
		await proveInSheet(page);
		const git = await sheetNamed(page, "Git");
		await expect(git.locator(".g-progress")).toContainText("Committed");
		await expect(git.locator(".g-rows")).toContainText("pulsar/fix-the-race");
		await expect(git.locator(".g-rows")).toContainText(
			"Not pushed to origin/pulsar/fix-the-race yet",
		);
	});

	test("Git menu/sheet opens only when an action is available", async ({
		page,
		request,
	}) => {
		const phone = isPhone();
		const id = await agentId(request, SELECT["codex@apparish"]!);
		let conflicted = 1;
		let preservePr = false;
		await page.route("**/git/status", async (route) => {
			const response = await route.fetch();
			await route.fulfill({
				response,
				json: {
					...(await response.json()),
					conflicted,
					behind: 0,
					ahead: 1,
					...(!preservePr && { pr: null }),
				},
			});
		});

		if (phone) {
			await page.setViewportSize({ width: 390, height: 844 });
			await page.goto(`/#/a/${encodeURIComponent(id)}`);
			await expect(page.getByRole("button", { name: /^Git: / })).toBeDisabled();
			await page.setViewportSize({ width: 350, height: 844 });
			const more = page.getByRole("button", { name: "More", exact: true });
			await more.click();
			const git = page.getByRole("menuitem", { name: "Git", exact: true });
			await expect(git).toBeDisabled();
			await git.click({ force: true });
			await expect(page.getByRole("dialog", { name: "Git" })).toBeHidden();
			conflicted = 0;
			await page.setViewportSize({ width: 390, height: 844 });
			await page.reload();
			await expect(page.getByRole("button", { name: /^Git: / })).toBeEnabled();
			await page.setViewportSize({ width: 350, height: 844 });
			await more.click();
			await expect(git).toBeEnabled();
			await git.click();
			const sheet = await sheetNamed(page, "Git");
			await expect(
				sheet.getByRole("button", { name: "Push", exact: true }),
			).toBeEnabled();
			preservePr = true;
			conflicted = 1;
			const withPr = await agentId(request, "name=apparish-auth");
			await page.goto(`/#/a/${encodeURIComponent(withPr)}`);
			await more.click();
			await expect(git).toBeEnabled();
			await git.click();
			const prSheet = await sheetNamed(page, "Git");
			await expect(
				prSheet.getByRole("button", { name: "Commit", exact: true }).first(),
			).toBeDisabled();
			await expect(
				prSheet.getByRole("button", { name: /PR #1402/ }),
			).toBeEnabled();
			return;
		}

		await page.goto(`/#/a/${encodeURIComponent(id)}`);
		const menu = split(page).getByRole("button", { name: "More git actions" });
		await expect(menu).toBeDisabled();
		await menu.click({ force: true });
		await expect(page.getByRole("menu")).toBeHidden();
		conflicted = 0;
		await page.reload();
		await expect(menu).toBeEnabled();
		await menu.click();
		await expect(page.getByRole("menuitem", { name: /^Push/ })).toBeEnabled();
	});

	test("disabled reasons and PR card with Ask to fix", async ({
		page,
		request,
		context,
	}) => {
		const phone = isPhone();
		if (phone) {
			await mockPost(request, "git", {
				agent: "codex@apparish",
				set: { behind: 2, ahead: 0 },
			});
			let sheet = await sheetFor(
				page,
				request,
				"name=codex@apparish branch=feat/billing",
			);
			await expect(
				sheet.getByRole("button", { name: "Push", exact: true }).first(),
			).toBeDisabled();
			await expect(sheet).toContainText(
				"Branch is behind upstream. Pull or rebase before pushing.",
			);
			await expect(sheet).toContainText(
				"Commit: Worktree is clean. Make changes before committing.",
			);

			sheet = await sheetFor(page, request, "name=apparish-auth");
			await sheet.getByRole("button", { name: /PR #1402/ }).click();
			const pr = await sheetNamed(page, "Pull request");
			await expect(pr.getByRole("region", { name: "Checks" })).toContainText(
				"1 failing",
			);
			await expect(pr.locator(".g-comment")).toHaveCount(2);
			expect(
				await contrastFailures(
					page,
					'[data-testid="git-sheet"] .p-sheet-frame *',
				),
			).toEqual([]);
			await pr
				.getByRole("button", { name: "Ask apparish-auth to fix" })
				.click();
			const ask = await sheetNamed(page, "Ask apparish-auth to fix");
			await expect(ask.getByLabel("Message")).toHaveValue(
				/^Please fix PR #1402/,
			);
			await ask.getByRole("button", { name: "Send to apparish-auth" }).click();
			await expectToast(page, "Asked apparish-auth to fix");
			return;
		}

		await mockPost(request, "git", {
			agent: "codex@apparish",
			set: { behind: 3, ahead: 0 },
		});
		await openDesktop(page, request, context, "codex@apparish");
		const main = split(page).getByRole("button", { name: "Push" });
		await expect(main).toHaveAttribute("aria-disabled", "true");
		await main.hover();
		await expect(page.getByRole("tooltip")).toHaveText(
			"Branch is behind upstream. Pull or rebase before pushing.",
		);
		await main.click({ force: true });
		await expect(page.getByRole("dialog")).toHaveCount(0);
		await split(page).getByRole("button", { name: "More git actions" }).click();
		const menu = page.getByRole("menu");
		await expect(menu.getByRole("menuitem", { name: /^Commit/ })).toContainText(
			"Worktree is clean. Make changes before committing.",
		);
		await expect(
			menu.getByRole("menuitem", { name: /^Commit/ }),
		).toHaveAttribute("aria-disabled", "true");
		await expect(menu.getByRole("menuitem", { name: /^Push/ })).toContainText(
			"Branch is behind upstream. Pull or rebase before pushing.",
		);
		await page.keyboard.press("Escape");
		await mockPost(request, "git", {
			agent: "codex@apparish",
			set: { behind: 0, ahead: 1, gh: "logged_out" },
		});
		await page.reload();
		await expect(
			split(page).getByRole("button", { name: "Push", exact: true }),
		).toBeVisible();
		await split(page).getByRole("button", { name: "More git actions" }).click();
		await expect(
			page.getByRole("menu").getByRole("menuitem", { name: /^Create PR/ }),
		).toContainText("gh isn't logged in on studio. Run gh auth login there.");

		await openDesktop(page, request, context, "apparish-auth", false);
		await page
			.locator(".session-header")
			.getByRole("button", { name: /^PR #1402/ })
			.click();
		const card = page.getByRole("dialog", { name: "Pull request" });
		await expect(card).toContainText("Fix the token refresh race");
		await expect(card).toContainText("Changes requested");
		const checks = card.getByRole("region", { name: "Checks" });
		await expect(checks).toContainText("1 failing");
		await expect(checks.locator(".g-check")).toHaveCount(3);
		await expect(
			card
				.getByRole("region", { name: "Review comments" })
				.locator(".g-comment"),
		).toHaveCount(2);
		await expect(card).toContainText("src/auth/refresh.ts:42");
		expect(await contrastFailures(page, ".g-pop *")).toEqual([]);
		await card
			.getByRole("button", { name: "Ask apparish-auth to fix" })
			.click();
		const ask = page.getByRole("dialog", { name: "Ask apparish-auth to fix" });
		const text = ask.getByLabel("Message");
		await expect(text).toHaveValue(/^Please fix PR #1402/);
		await expect(text).toHaveValue(
			/- test \(ubuntu\) \(https:\/\/ci\.example\/1\)/,
		);
		await expect(text).toHaveValue(
			/reviewer on src\/auth\/refresh\.ts:42: Use the mutex here too\./,
		);
		await ask.getByRole("button", { name: "Send to apparish-auth" }).click();
		await expectToast(page, "Asked apparish-auth to fix");
		await expect(ask).toHaveCount(0);
	});

	test("the default branch asks first; a failed push toasts git's words", async ({
		page,
		request,
		context,
		errors,
	}) => {
		test.skip(isPhone(), "desktop only");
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
				message: "Push rejected: protected branch (pre-receive hook declined)",
			},
		});
		await openDesktop(page, request, context, "omp-blocks");
		await split(page).getByRole("button", { name: "Commit & push" }).click();
		const dialog = page.getByRole("dialog", { name: "Commit changes" });
		await expect(dialog.locator(".g-chip.warn")).toHaveText("Default branch");
		await dialog.getByLabel("Commit message").fill("Update the readme");
		await dialog.getByRole("button", { name: "Commit", exact: true }).click();
		await expect(dialog.getByRole("alert")).toContainText(
			"Run on the default branch?",
		);
		await dialog.getByRole("button", { name: "Commit to main" }).click();
		await proveInSheet(page);
		const toast = await expectToast(page, "Action failed");
		await expect(toast).toContainText(
			"Push rejected: protected branch (pre-receive hook declined)",
		);
		await expect(
			split(page).getByRole("button", { name: "Push", exact: true }),
		).toBeVisible();
		allow409(errors);
	});

	test("an agent with no repo shows no git actions", async ({
		page,
		request,
	}) => {
		const id = await agentId(request, "name=omp@apparish");
		await page.goto(`/#/a/${encodeURIComponent(id)}`);
		if (isPhone()) {
			await page.getByRole("button", { name: "More", exact: true }).click();
			await expect(
				page.getByRole("menuitem", { name: "Files", exact: true }),
			).toBeVisible();
			await expect(
				page.getByRole("menuitem", {
					name: /^(Git$|Open Branch|Open Repository|Open Pull Request|Issue #)/,
				}),
			).toHaveCount(0);
			await expect(page.locator(".g-phone-btn, .p-changes-btn")).toHaveCount(0);
			return;
		}
		await expect(page.locator(".session-header h1")).toHaveText("omp@apparish");
		await expect(page.locator(".d-sh-model")).toBeVisible();
		await expect(split(page)).toHaveCount(0);
		await expect(
			page.locator(".d-sh-branch, .d-sh-pr, a.d-sh-repo, .cv-toggle"),
		).toHaveCount(0);
		await expect(
			page.getByRole("button", { name: "Files", exact: true }),
		).toBeVisible();
		await expect(
			page.getByText("Wakes it if idle", { exact: true }),
		).toHaveCount(0);
	});

	test("on another machine each step is one passkey check for exactly its params", async ({
		page,
		request,
		context,
		errors,
	}) => {
		test.skip(isPhone(), "desktop only");
		const id = await agentId(request, SELECT["codex@apparish"]!);
		const hello = await apiGet<{ machineId: string }>(request, "/api/v1/hello");
		await page.addInitScript(() => {
			(window as { __pulsarE2E?: object }).__pulsarE2E = {};
		});
		await setupPasskey(page, request, context);
		const address = `${hello.machineId}/${id}`;
		const act = (what: string, params: object) =>
			page.evaluate(
				async ({ address, what, params }) => {
					const h = (
						window as unknown as {
							__pulsarE2E: {
								api: {
									gitAct: (a: string, w: string, p: object) => Promise<unknown>;
								};
							};
						}
					).__pulsarE2E;
					try {
						return await h.api.gitAct(address, what, params);
					} catch (e) {
						return { code: (e as { code?: string }).code ?? "error" };
					}
				},
				{ address, what, params },
			);
		expect(await act("push", { confirmBusy: true })).toMatchObject({
			pushed: true,
			upstream: "origin/feat/billing",
		});
		expect(await act("pr", {})).toMatchObject({
			created: true,
			pr: { number: 1500 },
		});
		await mockPost(request, "git", {
			agent: "codex@apparish",
			set: { ahead: 1 },
		});
		expect(await act("push", {})).toEqual({ code: "confirm_busy" });
		allow409(errors);
	});
});
