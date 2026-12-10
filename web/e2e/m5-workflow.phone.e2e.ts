import { mkdirSync } from "node:fs";
import type { APIRequestContext, Page } from "@playwright/test";
import {
	agentId,
	expect,
	localhostBase,
	proveInSheet,
	resetPasskeys,
	test,
} from "./fixtures.ts";
import { softAuthenticator } from "./soft-webauthn.ts";
import { contrastFailures } from "./ui-audit.ts";

const SHOTS =
	"/Users/contra/.gemini/antigravity-cli/brain/d11f3f3e-9472-437f-8445-59c8b80b98bf/scratch/m5-shots";
const H = { "X-Pulsar": "1" };

const top = (page: Page) =>
	page.locator("ion-nav > .ion-page:not(.ion-page-hidden)").last();

function allow409(errors: string[]) {
	errors.splice(
		0,
		errors.length,
		...errors.filter((e) => !/status of 409/.test(e)),
	);
}

async function mockPost(
	request: APIRequestContext,
	path: string,
	body: object,
) {
	const res = await request.post(`/api/v1/__mock/${path}`, {
		headers: H,
		data: body,
	});
	expect(res.ok()).toBe(true);
}

async function shotAndCheckOverflow(
	page: Page,
	width: number,
	name: string,
	scheme: "light" | "dark",
	errors: string[],
) {
	mkdirSync(SHOTS, { recursive: true });
	await page.emulateMedia({ colorScheme: scheme });
	const scrollWidth = await page.evaluate(
		() => document.documentElement.scrollWidth,
	);
	expect(scrollWidth).toBeLessThanOrEqual(width);
	const before = errors.filter((e) =>
		/^Refused to apply a stylesheet/.test(e),
	).length;
	await page.screenshot({ path: `${SHOTS}/${name}-${scheme}.png` });
	// WebKit screenshots inject Playwright's own stylesheet, which the CSP refuses.
	let drop =
		errors.filter((e) => /^Refused to apply a stylesheet/.test(e)).length -
		before;
	for (let i = errors.length - 1; i >= 0 && drop > 0; i--) {
		if (/^Refused to apply a stylesheet/.test(errors[i] ?? "")) {
			errors.splice(i, 1);
			drop--;
		}
	}
}

test.describe("Milestone 5 workflows (phone, Duo & iPad)", () => {
	test.afterEach(async ({ request }) => {
		await mockPost(request, "realtime", { action: "restore" });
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
		await page.setViewportSize({ width: 626, height: 890 });
		await resetPasskeys(request);
		await softAuthenticator(page);

		const id = await agentId(request, "name=apparish-auth");
		await page.goto(
			`${localhostBase()}/#/file/${encodeURIComponent(id)}?path=src%2Fauth%2Frefresh.ts`,
		);
		const view = top(page).getByTestId("files-page");
		const editBtn = view.getByRole("button", { name: "Edit" });
		await expect(editBtn).toBeVisible();

		await editBtn.click();
		const editor = view.getByRole("textbox", { name: "Edit refresh.ts" });
		await expect(editor).toBeVisible();
		await shotAndCheckOverflow(
			page,
			626,
			"duo-626x890-file-editor",
			"light",
			errors,
		);
		await shotAndCheckOverflow(
			page,
			626,
			"duo-626x890-file-editor",
			"dark",
			errors,
		);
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
		await page.setViewportSize({ width: 466, height: 678 });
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
		await shotAndCheckOverflow(
			page,
			466,
			"duo-466x678-git-pr",
			"light",
			errors,
		);
		await shotAndCheckOverflow(page, 466, "duo-466x678-git-pr", "dark", errors);
		await page.emulateMedia({ colorScheme: "light" });

		await mergeRegion.getByRole("button", { name: "Confirm merge" }).click();
		await proveInSheet(page);
		await expect(
			page
				.locator("[data-sonner-toast]")
				.filter({ hasText: /Merged PR #1402/ }),
		).toBeVisible();

		// Multi-forge issue picker in New agent draft at iPad viewport.
		await page.setViewportSize({ width: 820, height: 1180 });
		await page.goto(`${localhostBase()}/#/new`);
		const draft = top(page).getByTestId("launch-draft");
		await draft.getByRole("button", { name: /From issue/ }).click();
		const picker = draft.getByRole("region", { name: "Start from issue" });
		await expect(picker).toBeVisible();

		await shotAndCheckOverflow(
			page,
			820,
			"ipad-820x1180-draft-issues",
			"light",
			errors,
		);
		await shotAndCheckOverflow(
			page,
			820,
			"ipad-820x1180-draft-issues",
			"dark",
			errors,
		);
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
		await page.setViewportSize({ width: 375, height: 812 });
		await resetPasskeys(request);
		await softAuthenticator(page);

		await page.goto(`${localhostBase()}/#/settings`);
		const p = top(page);
		const llmInput = p.getByLabel("API key", { exact: true });
		await llmInput.scrollIntoViewIfNeeded();
		await expect(llmInput).toBeVisible();

		await llmInput.fill("sk-mini-m5");
		await p.getByRole("button", { name: "Save LLM" }).click();
		await proveInSheet(page);
		await expect(p.getByText("Saved (file)")).toBeVisible();

		await p.getByLabel("Linear API key").fill("lin_api_mini_m5");
		await p.getByRole("button", { name: "Save Linear" }).click();
		await expect(p.getByText("Configured (file)")).toBeVisible();

		await shotAndCheckOverflow(
			page,
			375,
			"mini-375x812-settings-integrations",
			"light",
			errors,
		);
		await shotAndCheckOverflow(
			page,
			375,
			"mini-375x812-settings-integrations",
			"dark",
			errors,
		);
		await page.emulateMedia({ colorScheme: "light" });
		expect(
			await contrastFailures(page, ".ion-page:not(.ion-page-hidden) *"),
		).toEqual([]);
	});
});
