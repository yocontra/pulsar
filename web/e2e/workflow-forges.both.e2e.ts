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
import { contrastFailures } from "./ui-audit.ts";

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
		await view.getByRole("button", { name: "Edit" }).click();
		const editor = view.getByRole("textbox", { name: "Edit refresh.ts" });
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
			content: "// external change\nexport const version = 99;\n",
		});
		await view.getByRole("button", { name: "Edit" }).click();
		await editor.fill("// my overwrite\nexport const version = 3;\n");
		await view.getByRole("button", { name: "Save" }).click();
		await expect(
			view.getByRole("button", { name: "Reload latest" }),
		).toBeVisible();
		allow409(errors);
		await view.getByRole("button", { name: "Overwrite anyway" }).click();
		await expect(view.locator(".ds-code")).toContainText(
			"export const version = 3;",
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
			await sheet.getByRole("button", { name: /PR #1402/ }).click();
			await sheet.getByRole("button", { name: "Merge…" }).click();
			const mergeRegion = sheet.getByRole("region", { name: "Merge options" });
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
			await picker.getByRole("button", { name: "Jira", exact: true }).click();
			await picker.getByRole("button", { name: /OPS-88/ }).click();
			await expect(
				draft.getByRole("textbox", { name: "First message" }),
			).toHaveValue(/JIRA OPS-88: Audit stale worktree prune metrics/);
			return;
		}

		await page.setViewportSize(VIEWPORTS.laptop);
		await setupPasskey(page, request, context);
		await page.goto(`${localhostBase()}/#/a/${encodeURIComponent(id)}`);
		await page
			.locator(".session-header")
			.getByRole("button", { name: /^PR #1402/ })
			.click();
		const prDialog = page.getByRole("dialog", { name: "Pull request" });
		await prDialog.getByRole("button", { name: "Merge…" }).click();
		const mergeRegion = prDialog.getByRole("region", { name: "Merge options" });
		await mergeRegion.getByLabel("Method").selectOption("squash");
		await mergeRegion.getByLabel("Remove linked worktree").check();
		await mergeRegion.getByRole("button", { name: "Confirm merge" }).click();
		await proveInSheet(page);
		await expectToast(page, /Merged PR #1402/);

		await page
			.locator(".d-session-head")
			.getByRole("button", { name: "Issue #1378" })
			.click();
		await page
			.getByRole("dialog", { name: "Issue #1378" })
			.getByRole("button", { name: "Start agent in worktree" })
			.click();
		const draft = page.getByTestId("launch-draft");
		await expect(
			draft.getByRole("textbox", { name: "First message" }),
		).toHaveValue(/#1378: Token refresh races with logout/);

		await draft.getByRole("button", { name: /From issue/ }).click();
		const picker = draft.getByRole("region", { name: "Start from issue" });
		await picker.getByRole("button", { name: "Linear", exact: true }).click();
		await picker.getByRole("button", { name: /ENG-104/ }).click();
		await expect(
			draft.getByRole("textbox", { name: "First message" }),
		).toHaveValue(/LINEAR ENG-104: Zero-downtime passkey rotation/);
	});

	test("Settings Integrations & AI persists LLM and Linear keys", async ({
		page,
		request,
		context,
		browserName,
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
			await page.getByRole("button", { name: "Settings", exact: true }).click();
			await page
				.getByRole("navigation", { name: "Settings sections" })
				.getByRole("button", { name: "Integrations" })
				.click();
		}
		const root = activeRoot(page);
		const llmInput = root.getByLabel("API key", { exact: true });
		await llmInput.scrollIntoViewIfNeeded();
		await llmInput.fill("sk-test-forges");
		await root.getByRole("button", { name: "Save LLM" }).click();
		await proveInSheet(page);
		await expect(root.getByText("Saved (file)")).toBeVisible();
		await root.getByLabel("Linear API key").fill("lin_api_forges_test");
		await root.getByRole("button", { name: "Save Linear" }).click();
		await expect(root.getByText("Configured (file)")).toBeVisible();
	});
});
