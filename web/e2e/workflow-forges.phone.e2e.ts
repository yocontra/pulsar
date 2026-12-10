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
	auditViewport,
	mockPost,
	restoreMock,
	topPage,
	VIEWPORTS,
} from "./helpers.ts";
import { softAuthenticator } from "./soft-webauthn.ts";

test.describe("Workflows, file editor & multi-forge issues (phone, Duo & iPad)", () => {
	test.afterEach(async ({ request }) => {
		await restoreMock(request);
	});

	test("edits file & resolves 409 conflict on iPhone Duo unfolded (626x890)", async ({
		page,
		request,
		browserName,
		errors,
	}) => {
		test.skip(
			process.platform === "linux" && browserName === "webkit",
			"no WebAuthn in Linux WebKit",
		);
		await page.setViewportSize(VIEWPORTS.duoInner);
		await resetPasskeys(request);
		await softAuthenticator(page);

		const id = await agentId(request, "name=apparish-auth");
		await page.goto(
			`${localhostBase()}/#/file/${encodeURIComponent(id)}?path=src%2Fauth%2Frefresh.ts`,
		);
		const view = topPage(page).getByTestId("files-page");
		const editBtn = view.getByRole("button", { name: "Edit" });
		await expect(editBtn).toBeVisible();

		await editBtn.click();
		const editor = view.getByRole("textbox", { name: "Edit refresh.ts" });
		await expect(editor).toBeVisible();
		await auditViewport(page, "duo-626x890-file-editor", {
			width: VIEWPORTS.duoInner.width,
			scheme: "light",
			errors,
		});
		await auditViewport(page, "duo-626x890-file-editor", {
			width: VIEWPORTS.duoInner.width,
			scheme: "dark",
			errors,
		});
		await page.emulateMedia({ colorScheme: "light" });

		await editor.fill("// phone edit\nexport const mobileEdited = true;\n");
		await view.getByRole("button", { name: "Save" }).click();
		await proveInSheet(page);
		await expect(view.locator(".ds-code")).toContainText(
			"export const mobileEdited = true;",
		);

		await mockPost(request, "file-edit", {
			agent: id,
			path: "src/auth/refresh.ts",
			content: "// external change\nexport const mobileEdited = false;\n",
		});
		await view.getByRole("button", { name: "Edit" }).click();
		await editor.fill("// phone overwrite\nexport const finalEdit = 1;\n");
		await view.getByRole("button", { name: "Save" }).click();
		await expect(
			view.getByRole("button", { name: "Reload latest" }),
		).toBeVisible();
		allow409(errors);
		await view.getByRole("button", { name: "Overwrite anyway" }).click();
		await expect(view.locator(".ds-code")).toContainText(
			"export const finalEdit = 1;",
		);
	});

	test("git merge sheet & multi-forge Draft picker on Duo cover (466x678) & iPad (820x1180)", async ({
		page,
		request,
		browserName,
		errors,
	}) => {
		test.skip(
			process.platform === "linux" && browserName === "webkit",
			"no WebAuthn in Linux WebKit",
		);
		await page.setViewportSize(VIEWPORTS.duoCover);
		await resetPasskeys(request);
		await softAuthenticator(page);

		const id = await agentId(request, "name=apparish-auth");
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
		await auditViewport(page, "duo-466x678-git-pr", {
			width: VIEWPORTS.duoCover.width,
			scheme: "light",
			errors,
		});
		await auditViewport(page, "duo-466x678-git-pr", {
			width: VIEWPORTS.duoCover.width,
			scheme: "dark",
			errors,
		});
		await page.emulateMedia({ colorScheme: "light" });

		await mergeRegion.getByRole("button", { name: "Confirm merge" }).click();
		await proveInSheet(page);
		await expect(
			page
				.locator("[data-sonner-toast]")
				.filter({ hasText: /Merged PR #1402/ }),
		).toBeVisible();

		await page.setViewportSize(VIEWPORTS.ipad);
		await page.goto(`${localhostBase()}/#/new`);
		const draft = topPage(page).getByTestId("launch-draft");
		await draft.getByRole("button", { name: /From issue/ }).click();
		const picker = draft.getByRole("region", { name: "Start from issue" });
		await expect(picker).toBeVisible();

		await auditViewport(page, "ipad-820x1180-draft-issues", {
			width: VIEWPORTS.ipad.width,
			scheme: "light",
			errors,
		});
		await auditViewport(page, "ipad-820x1180-draft-issues", {
			width: VIEWPORTS.ipad.width,
			scheme: "dark",
			errors,
		});
		await page.emulateMedia({ colorScheme: "light" });

		await picker.getByRole("button", { name: "Jira", exact: true }).click();
		await expect(picker).toContainText("OPS-88");
		await picker.getByRole("button", { name: /OPS-88/ }).click();
		await expect(
			draft.getByRole("textbox", { name: "First message" }),
		).toHaveValue(/JIRA OPS-88: Audit stale worktree prune metrics/);
	});

	test("Settings Integrations & AI on iPhone 13 mini (375x812)", async ({
		page,
		request,
		browserName,
		errors,
	}) => {
		test.skip(
			process.platform === "linux" && browserName === "webkit",
			"no WebAuthn in Linux WebKit",
		);
		await page.setViewportSize(VIEWPORTS.mini);
		await resetPasskeys(request);
		await softAuthenticator(page);

		await page.goto(`${localhostBase()}/#/settings`);
		const p = topPage(page);
		const llmInput = p.getByLabel("API key", { exact: true });
		await llmInput.scrollIntoViewIfNeeded();
		await expect(llmInput).toBeVisible();

		await llmInput.fill("sk-mini-forges");
		await p.getByRole("button", { name: "Save LLM" }).click();
		await proveInSheet(page);
		await expect(p.getByText("Saved (file)")).toBeVisible();

		await p.getByLabel("Linear API key").fill("lin_api_mini_forges");
		await p.getByRole("button", { name: "Save Linear" }).click();
		await expect(p.getByText("Configured (file)")).toBeVisible();

		await auditViewport(page, "mini-375x812-settings-integrations", {
			width: VIEWPORTS.mini.width,
			scheme: "light",
			errors,
			contrastSelector: ".ion-page:not(.ion-page-hidden) *",
		});
		await auditViewport(page, "mini-375x812-settings-integrations", {
			width: VIEWPORTS.mini.width,
			scheme: "dark",
			errors,
		});
		await page.emulateMedia({ colorScheme: "light" });
	});
});
