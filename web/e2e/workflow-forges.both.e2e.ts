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
	expectNoHorizontalOverflow,
	expectToast,
	isPhone,
	mockPost,
	restoreMock,
	setupPlatformPasskey,
	skipWithoutWebAuthn,
	topPage,
	VIEWPORTS,
	withMockSession,
} from "./helpers.ts";
import { contrastFailures } from "./ui-audit.ts";

test.describe("Workflows, file editor & multi-forge issues", () => {
	test.afterEach(({ request }) => restoreMock(request));

	test("edits file in-app and resolves 409 conflict guard", async ({
		page,
		request,
		context,
		browserName,
		errors,
	}) => {
		const phone = isPhone();
		if (phone) skipWithoutWebAuthn(browserName);
		await page.setViewportSize(phone ? VIEWPORTS.duoInner : VIEWPORTS.desktop);
		const id = await agentId(request, "name=apparish-auth");
		await setupPlatformPasskey(page, request, context);

		await page.goto(
			`${localhostBase()}/#/file/${encodeURIComponent(id)}?path=src%2Fauth%2Frefresh.ts`,
		);
		const view = phone
			? topPage(page).getByTestId("files-page")
			: page.getByRole("main", { name: "Files" });
		await view.getByRole("button", { name: "Edit" }).click();
		const editor = view.getByRole("textbox", { name: "Edit refresh.ts" });
		if (phone) await expectNoHorizontalOverflow(page, VIEWPORTS.duoInner.width);
		await editor.fill("// edited\nexport const version = 2;\n");
		await view.getByRole("button", { name: "Save" }).click();
		await proveInSheet(page);
		await expect(view.locator(".ds-code")).toContainText(
			"export const version = 2;",
		);

		await mockPost(request, "file-edit", {
			agent: id,
			path: "src/auth/refresh.ts",
			content: "// external\nexport const version = 99;\n",
		});
		await view.getByRole("button", { name: "Edit" }).click();
		await editor.fill("// overwrite\nexport const version = 3;\n");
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

	test("git PR merge, multi-forge Draft picker, and Settings Integrations keys", async ({
		page,
		request,
		context,
		browserName,
	}) => {
		const phone = isPhone();
		if (phone) skipWithoutWebAuthn(browserName);
		await page.setViewportSize(phone ? VIEWPORTS.duoCover : VIEWPORTS.laptop);
		const id = await agentId(request, "name=apparish-auth");
		await setupPlatformPasskey(page, request, context);
		await page.goto(`${localhostBase()}/#/a/${encodeURIComponent(id)}`);

		let prHost = page.getByRole("dialog", { name: "Pull request" });
		if (phone) {
			await page.getByRole("button", { name: /^Git: / }).click();
			prHost = page.getByTestId("git-sheet");
			await prHost.getByRole("button", { name: /PR #1402/ }).click();
		} else {
			await openHeaderDetails(page);
			await page
				.locator(".session-header")
				.getByRole("button", { name: /^PR #1402/ })
				.click();
		}
		await prHost.getByRole("button", { name: "Merge…" }).click();
		if (phone) await expectNoHorizontalOverflow(page, VIEWPORTS.duoCover.width);
		else {
			const mergeRegion = prHost.getByRole("region", { name: "Merge options" });
			await mergeRegion.getByLabel("Method").selectOption("squash");
			await mergeRegion.getByLabel("Remove linked worktree").check();
			await page.route("**/git/merge", async (r) => {
				const response = await r.fetch();
				if (!response.ok()) return r.fulfill({ response });
				await r.fulfill({
					response,
					json: {
						...(await response.json()),
						worktreeRemoved: false,
						problem: "The worktree is still there: it is locked",
					},
				});
			});
		}
		await prHost
			.getByRole("region", { name: "Merge options" })
			.getByRole("button", { name: "Confirm merge" })
			.click();
		await proveInSheet(page);
		await expectToast(page, /Merged PR #1402/);
		if (!phone) await expectToast(page, /still there: it is locked/);

		if (phone) {
			await page.setViewportSize(VIEWPORTS.ipad);
			await page.goto(`${localhostBase()}/#/new`);
		} else {
			await openHeaderDetails(page);
			await page
				.locator(".d-session-head")
				.getByRole("button", { name: "Issue #1378" })
				.click();
			await page
				.getByRole("dialog", { name: "Issue #1378" })
				.getByRole("button", { name: "Start agent in worktree" })
				.click();
		}
		const draft = (phone ? topPage(page) : page).getByTestId("launch-draft");
		await draft.getByRole("button", { name: /From issue/ }).click();
		const picker = draft.getByRole("region", { name: "Start from issue" });
		await picker
			.getByLabel("Issue source")
			.selectOption(phone ? "jira" : "linear");
		await picker
			.getByRole("button", { name: phone ? /OPS-88/ : /ENG-104/ })
			.click();
		await expect(
			draft.getByRole("textbox", { name: "First message" }),
		).toHaveValue(phone ? /JIRA OPS-88:/ : /LINEAR ENG-104:/);

		if (phone) {
			await page.goto(`${localhostBase()}/#/settings`);
			await page.getByRole("button", { name: "Integrations" }).click();
		} else {
			await page.getByRole("button", { name: "Settings", exact: true }).click();
			await page
				.getByRole("navigation", { name: "Settings sections" })
				.getByRole("button", { name: "Integrations" })
				.click();
		}
		if (phone) {
			// A row with its value; the choice is in an action sheet, and each
			// issue tracker has a page.
			const tool = page.locator('button[data-setting="drafting-tool"]');
			await tool.click();
			await page.getByRole("button", { name: "Codex", exact: true }).click();
			await expect(tool).toContainText("Codex");
			const linear = page.locator('button[data-setting="provider-linear"]');
			await linear.click();
			await expect(page).toHaveURL(/#\/settings\/integrations%3Alinear$/);
			await topPage(page)
				.getByLabel("Linear API key")
				.fill("lin_api_forges_test");
			await topPage(page).getByRole("button", { name: "Save Linear" }).click();
			await expect(linear).toContainText("Connected");
			return;
		}
		const pickerCli = page.getByLabel("Drafting tool");
		await pickerCli.selectOption("codex");
		await expect(pickerCli).toHaveValue("codex");
		const linear = page.locator('button[data-provider="linear"]');
		await linear.click();
		await page.getByLabel("Linear API key").fill("lin_api_forges_test");
		await page.getByRole("button", { name: "Save Linear" }).click();
		await expect(linear.getByText("Connected")).toBeVisible();
	});

	test("a Linear save keeps the typed Jira token, and a failed plugin change says what failed", async ({
		page,
		request,
		errors,
	}) => {
		test.skip(isPhone(), "each tracker has its own page on the phone");
		await page.route("**/api/plugins/web/**", (route) => {
			const path = new URL(route.request().url()).pathname;
			if (path.endsWith("/manage/list"))
				return route.fulfill({
					json: {
						plugins: [
							{
								id: "demo",
								name: "Demo",
								source: "local",
								enabled: false,
								status: { state: "disabled" },
							},
						],
					},
				});
			if (path.endsWith("/manage/enable"))
				return route.fulfill({
					status: 500,
					json: { error: { message: "disk full" } },
				});
			return route.fallback();
		});
		await withMockSession(page, request);
		const nav = page.getByRole("navigation", { name: "Settings sections" });
		await page.evaluate(() => (location.hash = "#/settings/integrations"));
		await page.locator('button[data-provider="linear"]').click();
		await page.locator('button[data-provider="jira"]').click();
		const token = page.getByLabel("Jira API token");
		await token.fill("jira-secret");
		const key = page.getByLabel("Linear API key");
		await key.fill("lin_api_forges_test");
		await page.getByRole("button", { name: "Save Linear" }).click();
		await expect(key).toHaveValue("");
		await expect(token).toHaveValue("jira-secret");

		await nav.getByRole("button", { name: "Plugins" }).click();
		await page.getByRole("switch", { name: "Enable Demo" }).click();
		await expectToast(page, "Couldn't enable Demo.");
		const rest = errors.filter((e) => !/status of 500/.test(e));
		errors.splice(0, errors.length, ...rest);
	});
});
