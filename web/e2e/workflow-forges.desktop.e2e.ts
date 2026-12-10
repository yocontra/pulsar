import {
	agentId,
	expect,
	localhostBase,
	proveInSheet,
	test,
	withPasskey,
} from "./fixtures.ts";
import {
	allow409,
	auditViewport,
	mockPost,
	restoreMock,
	VIEWPORTS,
} from "./helpers.ts";
import {
	columnAlignmentFailures,
	contrastFailures,
	siblingAlignmentFailures,
} from "./ui-audit.ts";

test.describe("Workflows, file editor & multi-forge issues (desktop)", () => {
	test.afterEach(async ({ request }) => {
		await restoreMock(request);
	});

	test("edits file in-app and resolves 409 conflict guard at 1440x900", async ({
		page,
		request,
		context,
		errors,
	}) => {
		await page.setViewportSize(VIEWPORTS.desktop);
		const id = await agentId(request, "name=apparish-auth");
		await page.goto(`${localhostBase()}/`);
		await withPasskey(page, request, context);
		await page.goto(
			`${localhostBase()}/#/file/${encodeURIComponent(id)}?path=src%2Fauth%2Frefresh.ts`,
		);

		const main = page.getByRole("main", { name: "Files" });
		const editBtn = main.getByRole("button", { name: "Edit" });
		await expect(editBtn).toBeVisible();
		expect(
			await siblingAlignmentFailures(page, [".fv-reader-top"], {
				tolerance: 1.5,
				sameHeight: true,
			}),
		).toEqual([]);

		await editBtn.click();
		const editor = main.getByRole("textbox", { name: "Edit refresh.ts" });
		await expect(editor).toBeVisible();
		await auditViewport(page, "desktop-1440x900-file-editor", {
			scheme: "light",
		});
		await auditViewport(page, "desktop-1440x900-file-editor", {
			scheme: "dark",
		});
		await page.emulateMedia({ colorScheme: "light" });

		await editor.fill("// edited from web\nexport const version = 2;\n");
		await main.getByRole("button", { name: "Save" }).click();
		await proveInSheet(page);
		await expect(main.locator(".ds-code")).toContainText(
			"export const version = 2;",
		);

		await mockPost(request, "file-edit", {
			agent: id,
			path: "src/auth/refresh.ts",
			content: "// external agent edit\nexport const version = 99;\n",
		});

		await main.getByRole("button", { name: "Edit" }).click();
		await editor.fill("// my overwrite\nexport const version = 3;\n");
		await main.getByRole("button", { name: "Save" }).click();

		await expect(
			main.getByRole("button", { name: "Reload latest" }),
		).toBeVisible();
		await expect(
			main.getByRole("button", { name: "Overwrite anyway" }),
		).toBeVisible();
		allow409(errors);

		await main.getByRole("button", { name: "Overwrite anyway" }).click();
		await expect(main.locator(".ds-code")).toContainText(
			"export const version = 3;",
		);
		expect(await contrastFailures(page, ".fv-view *")).toEqual([]);
	});

	test("git suggest, PR merge + cleanup, and issue worktree launch at 1280x800", async ({
		page,
		request,
		context,
	}) => {
		await page.setViewportSize(VIEWPORTS.laptop);
		const id = await agentId(request, "name=apparish-auth");
		await page.goto(`${localhostBase()}/`);
		await withPasskey(page, request, context);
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

		await auditViewport(page, "desktop-1280x800-git-pr-merge", {
			scheme: "light",
		});
		await auditViewport(page, "desktop-1280x800-git-pr-merge", {
			scheme: "dark",
		});
		await page.emulateMedia({ colorScheme: "light" });

		await mergeRegion.getByRole("button", { name: "Confirm merge" }).click();
		await proveInSheet(page);
		await expect(page.locator("[data-sonner-toast]")).toContainText(
			/Merged PR #1402/,
		);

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
	});

	test("multi-forge issue picker in Draft + Settings Integrations at 1440x900", async ({
		page,
		request,
		context,
	}) => {
		await page.setViewportSize(VIEWPORTS.desktop);
		await page.goto(`${localhostBase()}/`);
		await withPasskey(page, request, context);
		await page.goto(`${localhostBase()}/#/new`);

		const draft = page.getByTestId("launch-draft");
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

		await auditViewport(page, "desktop-1440x900-draft-issues", {
			scheme: "light",
		});
		await auditViewport(page, "desktop-1440x900-draft-issues", {
			scheme: "dark",
		});
		await page.emulateMedia({ colorScheme: "light" });

		await picker.getByRole("button", { name: "Linear", exact: true }).click();
		await expect(picker).toContainText("ENG-104");
		await picker.getByRole("button", { name: /ENG-104/ }).click();

		await expect(draft.getByTestId("launch-workspace")).toHaveAccessibleName(
			"Workspace: New worktree",
		);
		await expect(
			draft.getByRole("textbox", { name: "First message" }),
		).toHaveValue(/LINEAR ENG-104: Zero-downtime passkey rotation/);

		await page.setViewportSize(VIEWPORTS.laptop);
		const openIntegrations = async () => {
			await page.getByRole("button", { name: "Settings", exact: true }).click();
			await page
				.getByRole("navigation", { name: "Settings sections" })
				.getByRole("button", { name: "Integrations" })
				.click();
			await expect(page.locator("#set-integrations")).toBeVisible();
		};
		await openIntegrations();

		await page.getByLabel("API key", { exact: true }).fill("sk-test-forges");
		await page.getByRole("button", { name: "Save LLM" }).click();
		await proveInSheet(page);
		await expect(page.getByText("Saved (file)")).toBeVisible();

		await page.getByLabel("Linear API key").fill("lin_api_forges_test");
		await page.getByRole("button", { name: "Save Linear" }).click();
		await expect(page.getByText("Configured (file)")).toBeVisible();

		await auditViewport(page, "desktop-1280x800-settings-integrations", {
			scheme: "light",
		});

		await page.reload();
		await openIntegrations();
		await expect(page.getByText("Saved (file)")).toBeVisible();
		await expect(page.getByText("Configured (file)")).toBeVisible();
	});
});
