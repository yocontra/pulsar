import type { Page } from "@playwright/test";
import {
	expect,
	localhostBase,
	proveInSheet,
	ready,
	registerPasskey,
	resetPasskeys,
	test,
} from "./fixtures.ts";
import { isPhone, mockPost, setupPasskey } from "./helpers.ts";
import { softAuthenticator } from "./soft-webauthn.ts";

const draft = (page: Page) => page.getByTestId("launch-draft");
async function usePath(page: Page, path: string) {
	await page.getByTestId("launch-project").click();
	await page.getByRole("button", { name: "Add path…" }).click();
	await page.getByRole("searchbox", { name: "Search projects..." }).fill(path);
	await page.getByRole("button", { name: `Use ${path}` }).click();
}

async function useModel(page: Page, model: string) {
	await page.getByTestId("launch-model").click();
	await page
		.getByRole("searchbox", { name: "Search or type a model…" })
		.fill(model);
	await page.getByRole("button", { name: `Use ${model}` }).click();
	// The phone picker is a sheet: it holds the focus until it has closed.
	if (isPhone())
		await expect(page.locator("ion-modal.show-modal")).toHaveCount(0);
}

test("start agent locally, handle trust/fail states, and validate machine settings", async ({
	page,
	request,
	context,
}) => {
	if (isPhone()) {
		await ready(page);
		await page.getByRole("button", { name: "New agent" }).click();
		const box = draft(page).getByRole("textbox", { name: "First message" });
		await box.fill("hello from the phone");
		await page.getByRole("button", { name: "Start agent" }).click();
		await page
			.getByRole("dialog", { name: "Confirm it's you" })
			.getByRole("button", { name: /close|cancel/i })
			.first()
			.click();
		await expect(box).toHaveValue("hello from the phone");
	} else {
		await setupPasskey(page, request, context);
		// Home has its own "New agent" button; this is the one in the sidebar.
		await page
			.getByRole("complementary", { name: "Pool" })
			.getByRole("button", { name: "New agent" })
			.click();
		await page.getByTestId("launch-harness").click();
		await expect(
			page.getByRole("option", { name: /OMP.*Not found on studio/ }),
		).toBeVisible();
		await page.getByRole("option", { name: /Codex/ }).click();
		await page.getByTestId("launch-workspace").click();
		await page.getByRole("option", { name: "New worktree" }).click();
		await usePath(page, "~/plain-folder");
		await expect(page.getByTestId("launch-why")).toHaveText(
			"Use Current checkout for folders outside Git.",
		);
		await page.getByTestId("launch-workspace").click();
		await page.getByRole("option", { name: "Current checkout" }).click();
		await draft(page)
			.getByRole("textbox", { name: "First message" })
			.fill("fix the login bug");
		await page.getByRole("button", { name: "Start agent" }).click();
		await proveInSheet(page);
		await expect(page).toHaveURL(/#\/a\/codex%3A/, { timeout: 15_000 });

		await page.keyboard.press("ControlOrMeta+Alt+KeyN");
		await usePath(page, "~/Projects/trust-me");
		// An empty first message cannot start an agent.
		await expect(
			page.getByRole("button", { name: "Start agent" }),
		).toBeDisabled();
		await expect(page.getByTestId("launch-why")).toHaveText(
			"Write a first message to start.",
		);
		await draft(page)
			.getByRole("textbox", { name: "First message" })
			.fill("trust this folder");
		await page.getByRole("button", { name: "Start agent" }).click();
		await expect(
			draft(page).locator(".ds-status-text", {
				hasText: "Waiting in the terminal",
			}),
		).toBeVisible({ timeout: 10_000 });
		await mockPost(request, "launch/answer");
		await expect(page).toHaveURL(/#\/a\//, { timeout: 15_000 });
	}
});

test("first-turn settings match launch machine and refusal keeps message", async ({
	page,
	request,
}) => {
	await resetPasskeys(request);
	await softAuthenticator(page);
	await page.goto(`${localhostBase()}/#/new?machine=desk`);
	await registerPasskey(page);
	const d = draft(page);
	await d.getByTestId("launch-harness").click();
	await page.getByRole("option", { name: /Codex/ }).click();
	await useModel(page, "studio-model");
	await d
		.getByRole("textbox", { name: "First message" })
		.fill("launch settings ready");
	await d.getByRole("button", { name: "Start agent" }).click();
	await expect(d.getByRole("alert")).toContainText("your message was not sent");
	await useModel(page, "desk-model");
	await d.getByRole("button", { name: "Start agent" }).click();
	await expect(page).toHaveURL(/#\/a\//, { timeout: 15_000 });
});
