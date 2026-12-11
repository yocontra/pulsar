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

	test("commit & push, branch/PR creation, and Ask to fix", async ({
		page,
		request,
		context,
		browserName,
	}) => {
		if (isPhone()) {
			skipWithoutWebAuthn(browserName);
			const sheet = await sheetFor(page, request, "name=apparish-auth");
			expect(
				await contrastFailures(
					page,
					'[data-testid="git-sheet"] .p-sheet-frame *',
				),
			).toEqual([]);
			await sheet.getByRole("button", { name: "Commit & push" }).click();
			const form = await sheetNamed(page, "Commit changes");
			await form.getByRole("button", { name: "Draft from changes" }).click();
			await form.getByRole("button", { name: "Commit", exact: true }).click();
			await page
				.getByRole("alertdialog", { name: "apparish-auth is working" })
				.getByRole("button", { name: "Commit anyway" })
				.click();
			await proveInSheet(page);
			await expect(
				(await sheetNamed(page, "Git")).locator(".g-progress"),
			).toHaveText("Pushed to origin/fix-1378");

			await sheet.getByRole("button", { name: /PR #1402/ }).click();
			const pr = await sheetNamed(page, "Pull request");
			await expect(pr.getByRole("region", { name: "Checks" })).toContainText(
				"1 failing",
			);
			await pr
				.getByRole("button", { name: "Ask apparish-auth to fix" })
				.click();
			await (await sheetNamed(page, "Ask apparish-auth to fix"))
				.getByRole("button", { name: "Send to apparish-auth" })
				.click();
			await expectToast(page, "Asked apparish-auth to fix");
			return;
		}

		await openDesktop(page, request, context, "apparish-auth");
		await split(page).getByRole("button", { name: "Commit & push" }).click();
		const dialog = page.getByRole("dialog", { name: "Commit changes" });
		await expect(dialog.locator(".g-files-title")).toHaveText("7 files");
		await dialog.getByRole("button", { name: "Edit" }).click();
		await dialog.getByRole("checkbox", { name: "NOTES.md" }).uncheck();
		await expect(dialog.locator(".g-files-title")).toHaveText("6 of 7 files");
		await dialog.getByRole("button", { name: "Draft from changes" }).click();
		await expect(dialog.getByLabel("Commit message")).toHaveValue(/^Update /);
		expect(await contrastFailures(page, ".g-commit *")).toEqual([]);
		await dialog.getByRole("button", { name: "Commit", exact: true }).click();
		await page
			.getByRole("alertdialog", { name: "apparish-auth is working" })
			.getByRole("button", { name: "Commit anyway" })
			.click();
		await proveInSheet(page);
		await expect(status(page)).toHaveText("Pushed to origin/fix-1378");

		await openDesktop(page, request, context, "codex@apparish", false);
		await split(page).getByRole("button", { name: "Push & create PR" }).click();
		await page
			.getByRole("alertdialog", { name: "codex@apparish is working" })
			.getByRole("button", { name: "Push anyway" })
			.click();
		await expect(
			status(page).getByRole("link", { name: "Created PR #1500" }),
		).toBeVisible();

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

	test("disabled push reasons, commit on new branch (phone), default branch warning, and no-repo hiding", async ({
		page,
		request,
		context,
		browserName,
		errors,
	}) => {
		if (isPhone()) {
			skipWithoutWebAuthn(browserName);
			await mockPost(request, "git", {
				agent: "codex@apparish",
				set: { behind: 2, ahead: 0 },
			});
			const behindSheet = await sheetFor(
				page,
				request,
				"name=codex@apparish branch=feat/billing",
			);
			await expect(
				behindSheet.getByRole("button", { name: "Push", exact: true }).first(),
			).toBeDisabled();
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
			const omp = await agentId(request, "name=omp@apparish");
			await page.goto(`/#/a/${encodeURIComponent(omp)}`);
			await page.getByRole("button", { name: "More", exact: true }).click();
			await expect(
				page.getByRole("menuitem", { name: /^(Git$|Open Branch|Issue #)/ }),
			).toHaveCount(0);
			return;
		}

		await mockPost(request, "git", {
			agent: "codex@apparish",
			set: { behind: 3, ahead: 0 },
		});
		await openDesktop(page, request, context, "codex@apparish");
		await expect(
			split(page).getByRole("button", { name: "Push" }),
		).toHaveAttribute("aria-disabled", "true");
		await split(page).getByRole("button", { name: "More git actions" }).click();
		await expect(
			page.getByRole("menu").getByRole("menuitem", { name: /^Push/ }),
		).toContainText("Branch is behind upstream");
		await page.keyboard.press("Escape");

		const omp = await agentId(request, "name=omp@apparish");
		await page.goto(`${localhostBase()}/#/a/${encodeURIComponent(omp)}`);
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
				message: "Push rejected: protected branch",
			},
		});
		await openDesktop(page, request, context, "omp-blocks", false);
		await split(page).getByRole("button", { name: "Commit & push" }).click();
		const dialog = page.getByRole("dialog", { name: "Commit changes" });
		await expect(dialog.locator(".g-chip.warn")).toHaveText("Default branch");
		await dialog.getByLabel("Commit message").fill("Update the readme");
		await dialog.getByRole("button", { name: "Commit", exact: true }).click();
		await dialog.getByRole("button", { name: "Commit to main" }).click();
		await expectToast(page, "Push rejected: protected branch");
		allow409(errors);
	});
});
