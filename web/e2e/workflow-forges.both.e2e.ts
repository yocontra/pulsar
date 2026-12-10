import {
	agentId,
	expect,
	localhostBase,
	proveInSheet,
	resetPasskeys,
	test,
} from "./fixtures.ts";
import {
	activeRoot,
	allow409,
	auditSchemes,
	auditViewport,
	expectToast,
	isPhone,
	mockPost,
	restoreMock,
	setupPasskey,
	skipWithoutWebAuthn,
	topPage,
	VIEWPORTS,
} from "./helpers.ts";
import { softAuthenticator } from "./soft-webauthn.ts";
import {
	columnAlignmentFailures,
	contrastFailures,
	siblingAlignmentFailures,
} from "./ui-audit.ts";

test.describe("Workflows, file editor & multi-forge issues", () => {
	test.afterEach(async ({ request }) => {
		await restoreMock(request);
	});

	test("edits file in-app and resolves 409 conflict guard", async ({
		page,
		request,
		context,
		browserName,
		errors,
	}) => {
		const phone = isPhone();
		if (phone) skipWithoutWebAuthn(browserName);
		const vp = phone ? VIEWPORTS.duoInner : VIEWPORTS.desktop;
		await page.setViewportSize(vp);
		const id = await agentId(request, "name=apparish-auth");
		if (phone) {
			await resetPasskeys(request);
			await softAuthenticator(page);
		} else {
			await setupPasskey(page, request, context);
		}
		await page.goto(
			`${localhostBase()}/#/file/${encodeURIComponent(id)}?path=src%2Fauth%2Frefresh.ts`,
		);

		const view = phone
			? topPage(page).getByTestId("files-page")
			: page.getByRole("main", { name: "Files" });
		const editBtn = view.getByRole("button", { name: "Edit" });
		await expect(editBtn).toBeVisible();
		if (!phone) {
			expect(
				await siblingAlignmentFailures(page, [".fv-reader-top"], {
					tolerance: 1.5,
					sameHeight: true,
				}),
			).toEqual([]);
		}

		await editBtn.click();
		const editor = view.getByRole("textbox", { name: "Edit refresh.ts" });
		await expect(editor).toBeVisible();
		await auditSchemes(
			page,
			phone ? "duo-626x890-file-editor" : "desktop-1440x900-file-editor",
			phone ? { width: vp.width, errors } : {},
		);

		await editor.fill(
			phone
				? "// phone edit\nexport const mobileEdited = true;\n"
				: "// edited from web\nexport const version = 2;\n",
		);
		await view.getByRole("button", { name: "Save" }).click();
		await proveInSheet(page);
		await expect(view.locator(".ds-code")).toContainText(
			phone ? "export const mobileEdited = true;" : "export const version = 2;",
		);

		await mockPost(request, "file-edit", {
			agent: id,
			path: "src/auth/refresh.ts",
			content: phone
				? "// external change\nexport const mobileEdited = false;\n"
				: "// external agent edit\nexport const version = 99;\n",
		});

		await view.getByRole("button", { name: "Edit" }).click();
		await editor.fill(
			phone
				? "// phone overwrite\nexport const finalEdit = 1;\n"
				: "// my overwrite\nexport const version = 3;\n",
		);
		await view.getByRole("button", { name: "Save" }).click();

		await expect(
			view.getByRole("button", { name: "Reload latest" }),
		).toBeVisible();
		await expect(
			view.getByRole("button", { name: "Overwrite anyway" }),
		).toBeVisible();
		allow409(errors);

		await view.getByRole("button", { name: "Overwrite anyway" }).click();
		await expect(view.locator(".ds-code")).toContainText(
			phone ? "export const finalEdit = 1;" : "export const version = 3;",
		);
		if (!phone) expect(await contrastFailures(page, ".fv-view *")).toEqual([]);
	});

	test("git PR merge + cleanup and multi-forge Draft picker", async ({
		page,
		request,
		context,
		browserName,
		errors,
	}) => {
		const phone = isPhone();
		if (phone) skipWithoutWebAuthn(browserName);
		const id = await agentId(request, "name=apparish-auth");

		if (phone) {
			await page.setViewportSize(VIEWPORTS.duoCover);
			await resetPasskeys(request);
			await softAuthenticator(page);

			await page.goto(`${localhostBase()}/#/a/${encodeURIComponent(id)}`);
			await page.getByRole("button", { name: /^Git: / }).click();
			const sheet = page.getByTestId("git-sheet");
			await expect(sheet).toBeVisible();
			await sheet.getByRole("button", { name: /PR #1402/ }).click();
			await expect(sheet.getByRole("heading", { level: 2 })).toHaveText(
				"Pull request",
			);
			await sheet.getByRole("button", { name: "Merge…" }).click();
			const mergeRegion = sheet.getByRole("region", { name: "Merge options" });
			await expect(mergeRegion).toBeVisible();
			await auditSchemes(page, "duo-466x678-git-pr", {
				width: VIEWPORTS.duoCover.width,
				errors,
			});
			await mergeRegion.getByRole("button", { name: "Confirm merge" }).click();
			await proveInSheet(page);
			await expectToast(page, /Merged PR #1402/);

			await page.setViewportSize(VIEWPORTS.ipad);
			await page.goto(`${localhostBase()}/#/new`);
			const draft = topPage(page).getByTestId("launch-draft");
			await draft.getByRole("button", { name: /From issue/ }).click();
			const picker = draft.getByRole("region", { name: "Start from issue" });
			await expect(picker).toBeVisible();
			await auditSchemes(page, "ipad-820x1180-draft-issues", {
				width: VIEWPORTS.ipad.width,
				errors,
			});
			await picker.getByRole("button", { name: "Jira", exact: true }).click();
			await expect(picker).toContainText("OPS-88");
			await picker.getByRole("button", { name: /OPS-88/ }).click();
			await expect(
				draft.getByRole("textbox", { name: "First message" }),
			).toHaveValue(/JIRA OPS-88: Audit stale worktree prune metrics/);
			return;
		}

		await page.setViewportSize(VIEWPORTS.laptop);
		await setupPasskey(page, request, context);
		await page.goto(`${localhostBase()}/#/a/${encodeURIComponent(id)}`);
		await expect(page.locator(".session-header h1")).toHaveText(
			"apparish-auth",
		);

		await page
			.getByRole("group", { name: "Git actions" })
			.getByRole("button", { name: "Commit & push" })
			.click();
		const commitDialog = page.getByRole("dialog", { name: "Commit changes" });
		await expect(commitDialog).toBeVisible();
		await commitDialog
			.getByRole("button", { name: "Draft from changes" })
			.click();
		await expect(commitDialog.getByLabel("Commit message")).toHaveValue(
			/^Update /,
		);
		await commitDialog.getByRole("button", { name: "Cancel" }).click();

		await page
			.locator(".session-header")
			.getByRole("button", { name: /^PR #1402/ })
			.click();
		const prDialog = page.getByRole("dialog", { name: "Pull request" });
		await expect(prDialog).toBeVisible();
		await prDialog.getByRole("button", { name: "Merge…" }).click();
		const mergeRegion = prDialog.getByRole("region", { name: "Merge options" });
		await expect(mergeRegion).toBeVisible();
		expect(
			await siblingAlignmentFailures(page, [".g-pr-foot", ".g-merge-actions"], {
				tolerance: 1.5,
				sameHeight: true,
			}),
		).toEqual([]);
		await mergeRegion.getByLabel("Method").selectOption("squash");
		await mergeRegion.getByLabel("Remove linked worktree").check();
		await auditSchemes(page, "desktop-1280x800-git-pr-merge");

		await mergeRegion.getByRole("button", { name: "Confirm merge" }).click();
		await proveInSheet(page);
		await expectToast(page, /Merged PR #1402/);

		await page
			.locator(".d-session-head")
			.getByRole("button", { name: "Issue #1378" })
			.click();
		const issueDialog = page.getByRole("dialog", { name: "Issue #1378" });
		await expect(issueDialog).toBeVisible();
		await issueDialog
			.getByRole("button", { name: "Start agent in worktree" })
			.click();
		await expect(page).toHaveURL(/#\/new/);
		const draft = page.getByTestId("launch-draft");
		await expect(draft.getByTestId("launch-workspace")).toHaveAccessibleName(
			"Workspace: New worktree",
		);
		await expect(
			draft.getByRole("textbox", { name: "First message" }),
		).toHaveValue(/#1378: Token refresh races with logout/);

		// Multi-forge issue picker in Draft
		await page.setViewportSize(VIEWPORTS.desktop);
		await page.goto(`${localhostBase()}/#/new`);
		await draft.getByRole("button", { name: /From issue/ }).click();
		const picker = draft.getByRole("region", { name: "Start from issue" });
		await expect(picker).toBeVisible();
		expect(
			await columnAlignmentFailures(
				page,
				".ld-issue-row .ld-issue-title",
				"left",
				1.5,
			),
		).toEqual([]);
		expect(
			await siblingAlignmentFailures(page, [".ld-issue-filters"], {
				tolerance: 1.5,
				sameHeight: true,
			}),
		).toEqual([]);
		await auditSchemes(page, "desktop-1440x900-draft-issues");
		await picker.getByRole("button", { name: "Linear", exact: true }).click();
		await expect(picker).toContainText("ENG-104");
		await picker.getByRole("button", { name: /ENG-104/ }).click();
		await expect(draft.getByTestId("launch-workspace")).toHaveAccessibleName(
			"Workspace: New worktree",
		);
		await expect(
			draft.getByRole("textbox", { name: "First message" }),
		).toHaveValue(/LINEAR ENG-104: Zero-downtime passkey rotation/);
	});

	test("Settings Integrations & AI persists LLM and Linear keys", async ({
		page,
		request,
		context,
		browserName,
		errors,
	}) => {
		const phone = isPhone();
		if (phone) skipWithoutWebAuthn(browserName);
		await page.setViewportSize(phone ? VIEWPORTS.mini : VIEWPORTS.laptop);
		if (phone) {
			await resetPasskeys(request);
			await softAuthenticator(page);
			await page.goto(`${localhostBase()}/#/settings`);
		} else {
			await setupPasskey(page, request, context);
		}

		const openIntegrations = async () => {
			if (phone) return;
			await page.getByRole("button", { name: "Settings", exact: true }).click();
			await page
				.getByRole("navigation", { name: "Settings sections" })
				.getByRole("button", { name: "Integrations" })
				.click();
			await expect(page.locator("#set-integrations")).toBeVisible();
		};
		await openIntegrations();

		const root = activeRoot(page);
		const llmInput = root.getByLabel("API key", { exact: true });
		await llmInput.scrollIntoViewIfNeeded();
		await expect(llmInput).toBeVisible();

		await llmInput.fill(phone ? "sk-mini-forges" : "sk-test-forges");
		await root.getByRole("button", { name: "Save LLM" }).click();
		await proveInSheet(page);
		await expect(root.getByText("Saved (file)")).toBeVisible();

		await root
			.getByLabel("Linear API key")
			.fill(phone ? "lin_api_mini_forges" : "lin_api_forges_test");
		await root.getByRole("button", { name: "Save Linear" }).click();
		await expect(root.getByText("Configured (file)")).toBeVisible();

		if (phone) {
			await auditSchemes(page, "mini-375x812-settings-integrations", {
				width: VIEWPORTS.mini.width,
				errors,
				contrastSelector: ".ion-page:not(.ion-page-hidden) *",
			});
			return;
		}
		await auditViewport(page, "desktop-1280x800-settings-integrations", {
			scheme: "light",
		});
		await page.reload();
		await openIntegrations();
		await expect(page.getByText("Saved (file)")).toBeVisible();
		await expect(page.getByText("Configured (file)")).toBeVisible();
	});
});
