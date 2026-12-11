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
	expectToast,
	isPhone,
	mockPost,
	restoreMock,
	setupPasskey,
	skipWithoutWebAuthn,
} from "./helpers.ts";
import { softAuthenticator } from "./soft-webauthn.ts";
import { contrastFailures } from "./ui-audit.ts";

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
		if (isPhone()) {
			skipWithoutWebAuthn(browserName);
			const sheet = await sheetFor(page, request, "name=apparish-auth");
			await expect(sheet.locator(".g-rows")).toContainText("fix-1378");
			expect(
				await contrastFailures(
					page,
					'[data-testid="git-sheet"] .p-sheet-frame *',
				),
			).toEqual([]);
			await sheet.getByRole("button", { name: "Commit & push" }).click();
			const form = await sheetNamed(page, "Commit changes");
			await expect(form.locator(".g-file")).toHaveCount(7);
			await form.getByRole("button", { name: "Draft from changes" }).click();
			await expect(form.getByPlaceholder("Describe your changes…")).toHaveValue(
				/^Update /,
			);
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
			return;
		}

		await openDesktop(page, request, context, "apparish-auth");
		await split(page).getByRole("button", { name: "Commit & push" }).click();
		const dialog = page.getByRole("dialog", { name: "Commit changes" });
		await expect(dialog.locator(".g-files-title")).toHaveText("7 files");
		const commit = dialog.getByRole("button", { name: "Commit", exact: true });
		await expect(commit).toBeDisabled();
		await dialog.getByRole("button", { name: "Edit" }).click();
		await dialog.getByRole("checkbox", { name: "NOTES.md" }).uncheck();
		await expect(dialog.locator(".g-files-title")).toHaveText("6 of 7 files");
		await dialog.getByRole("button", { name: "Draft from changes" }).click();
		await expect(dialog.getByLabel("Commit message")).toHaveValue(/^Update /);
		expect(await contrastFailures(page, ".g-commit *")).toEqual([]);
		await commit.click();
		await page
			.getByRole("alertdialog", { name: "apparish-auth is working" })
			.getByRole("button", { name: "Commit anyway" })
			.click();
		await proveInSheet(page);
		await expect(status(page)).toHaveText("Pushed to origin/fix-1378");
	});

	test("push & create PR (desktop) or commit on new branch (phone)", async ({
		page,
		request,
		context,
		browserName,
	}) => {
		if (isPhone()) {
			skipWithoutWebAuthn(browserName);
			const sheet = await sheetFor(page, request, "name=apparish-auth");
			await sheet.getByRole("button", { name: "Commit", exact: true }).click();
			const form = await sheetNamed(page, "Commit changes");
			await form
				.getByPlaceholder("Describe your changes…")
				.fill("Fix the race");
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
			await expect(git.locator(".g-rows")).toContainText("pulsar/fix-the-race");
			return;
		}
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

	test("disabled reasons and PR card with Ask to fix", async ({
		page,
		request,
		context,
	}) => {
		if (isPhone()) {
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
			sheet = await sheetFor(page, request, "name=apparish-auth");
			await sheet.getByRole("button", { name: /PR #1402/ }).click();
			const pr = await sheetNamed(page, "Pull request");
			await expect(pr.getByRole("region", { name: "Checks" })).toContainText(
				"1 failing",
			);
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
		await split(page).getByRole("button", { name: "More git actions" }).click();
		await expect(
			page.getByRole("menu").getByRole("menuitem", { name: /^Push/ }),
		).toContainText(
			"Branch is behind upstream. Pull or rebase before pushing.",
		);
		await page.keyboard.press("Escape");

		await openDesktop(page, request, context, "apparish-auth", false);
		await page
			.locator(".session-header")
			.getByRole("button", { name: /^PR #1402/ })
			.click();
		const card = page.getByRole("dialog", { name: "Pull request" });
		await expect(card.getByRole("region", { name: "Checks" })).toContainText(
			"1 failing",
		);
		expect(await contrastFailures(page, ".g-pop *")).toEqual([]);
		await card
			.getByRole("button", { name: "Ask apparish-auth to fix" })
			.click();
		const ask = page.getByRole("dialog", { name: "Ask apparish-auth to fix" });
		await expect(ask.getByLabel("Message")).toHaveValue(/^Please fix PR #1402/);
		await ask.getByRole("button", { name: "Send to apparish-auth" }).click();
		await expectToast(page, "Asked apparish-auth to fix");
	});

	test("default branch warning + failed push toast (desktop) and no-repo hiding", async ({
		page,
		request,
		context,
		errors,
	}) => {
		const omp = await agentId(request, "name=omp@apparish");
		await page.goto(`/#/a/${encodeURIComponent(omp)}`);
		if (isPhone()) {
			await page.getByRole("button", { name: "More", exact: true }).click();
			await expect(
				page.getByRole("menuitem", { name: "Files", exact: true }),
			).toBeVisible();
			await expect(
				page.getByRole("menuitem", { name: /^(Git$|Open Branch|Issue #)/ }),
			).toHaveCount(0);
			return;
		}
		await expect(split(page)).toHaveCount(0);
		await expect(
			page.getByRole("button", { name: "Files", exact: true }),
		).toBeVisible();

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
		await expectToast(
			page,
			"Push rejected: protected branch (pre-receive hook declined)",
		);
		allow409(errors);
	});
});
