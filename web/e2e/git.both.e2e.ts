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

const SEL: Record<string, string> = {
	"codex@apparish": "name=codex@apparish branch=feat/billing",
};

async function openAgentGit(
	page: Page,
	request: APIRequestContext,
	context: BrowserContext,
	name: string,
	auth = true,
) {
	const id = await agentId(request, SEL[name] ?? `name=${name}`);
	if (auth) {
		if (isPhone()) {
			await resetPasskeys(request);
			await softAuthenticator(page);
		} else await setupPasskey(page, request, context);
	}
	await page.goto(`${localhostBase()}/#/a/${encodeURIComponent(id)}`);
	if (isPhone()) {
		await page.getByRole("button", { name: /^Git: / }).click();
		return sheetNamed(page, "Git");
	}
	await expect(page.locator(".session-header h1")).toHaveText(name);
	return page.getByRole("group", { name: "Git actions" });
}

async function sheetNamed(page: Page, name: string) {
	await expect(page.getByRole("dialog", { name: "Git" })).toBeVisible();
	const s = page.getByTestId("git-sheet");
	await expect(s.getByRole("heading", { level: 2 })).toHaveText(name);
	return s;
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
		expect(
			await contrastFailures(
				page,
				phone ? '[data-testid="git-sheet"] .p-sheet-frame *' : ".g-commit *",
			),
		).toEqual(phone ? [] : await contrastFailures(page, ".g-commit *"));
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
		await form.getByRole("button", { name: "Draft from changes" }).click();
		if (!phone) {
			await expect(form.getByLabel("Commit message")).toHaveValue(/^Update /);
			expect(await contrastFailures(page, ".g-commit *")).toEqual([]);
		}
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
			await expect(
				progress.getByRole("link", { name: "Created PR #1500" }),
			).toBeVisible();
			await openAgentGit(page, request, context, "apparish-auth", false);
		}
		await (phone ? host : page.locator(".session-header"))
			.getByRole("button", { name: /^PR #1402/ })
			.click();
		const pr = phone
			? await sheetNamed(page, "Pull request")
			: page.getByRole("dialog", { name: "Pull request" });
		await expect(pr.getByRole("region", { name: "Checks" })).toContainText(
			"1 failing",
		);
		if (!phone) expect(await contrastFailures(page, ".g-pop *")).toEqual([]);
		await pr.getByRole("button", { name: "Ask apparish-auth to fix" }).click();
		const ask = phone
			? await sheetNamed(page, "Ask apparish-auth to fix")
			: page.getByRole("dialog", { name: "Ask apparish-auth to fix" });
		if (!phone)
			await expect(ask.getByLabel("Message")).toHaveValue(
				/^Please fix PR #1402/,
			);
		await ask.getByRole("button", { name: "Send to apparish-auth" }).click();
		await expectToast(page, "Asked apparish-auth to fix");
	});

	test("disabled push, commit on new branch, protected main warning, and no-repo hiding", async ({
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
		const codex = await openAgentGit(page, request, context, "codex@apparish");
		if (phone) {
			await expect(
				codex.getByRole("button", { name: "Push", exact: true }).first(),
			).toBeDisabled();
			const sheet = await openAgentGit(
				page,
				request,
				context,
				"apparish-auth",
				false,
			);
			await sheet.getByRole("button", { name: "Commit", exact: true }).click();
			const form = await sheetNamed(page, "Commit changes");
			await form
				.getByPlaceholder("Describe your changes…")
				.fill("Fix the race");
			await form.getByRole("button", { name: "Commit on new branch" }).click();
			await expect(form.getByLabel("New branch")).toHaveValue(
				"pulsar/fix-the-race",
			);
			await page.goto(
				`/#/a/${encodeURIComponent(await agentId(request, "name=omp@apparish"))}`,
			);
			await page.getByRole("button", { name: "More", exact: true }).click();
			await expect(
				page.getByRole("menuitem", { name: /^(Git$|Open Branch|Issue #)/ }),
			).toHaveCount(0);
			return;
		}
		await expect(codex.getByRole("button", { name: "Push" })).toHaveAttribute(
			"aria-disabled",
			"true",
		);
		await codex.getByRole("button", { name: "More git actions" }).click();
		await expect(
			page.getByRole("menu").getByRole("menuitem", { name: /^Push/ }),
		).toContainText("Branch is behind upstream");
		await page.keyboard.press("Escape");

		await page.goto(
			`${localhostBase()}/#/a/${encodeURIComponent(await agentId(request, "name=omp@apparish"))}`,
		);
		await expect(page.getByRole("group", { name: "Git actions" })).toHaveCount(
			0,
		);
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
		await expectToast(page, "Push rejected: protected branch");
		allow409(errors);
	});
});
