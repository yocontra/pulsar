import { agentId, expect, ready, test } from "./fixtures.ts";
import {
	expectNoHorizontalOverflow,
	isPhone,
	mockPost,
	restoreMock,
	VIEWPORTS,
	withMockSession,
} from "./helpers.ts";

test.describe("Agent control, checkpoints & attribution", () => {
	test.afterEach(async ({ request }) => {
		await restoreMock(request);
	});

	test("Launch Draft profile chips, Auto machine, .env hints, and fold continuity", async ({
		page,
		request,
	}) => {
		const phone = isPhone();
		if (phone) await page.setViewportSize(VIEWPORTS.duoCover);
		await withMockSession(page, request);
		await page.evaluate(() => {
			location.hash = "#/new";
		});
		const profiles = page.getByRole("group", { name: "Launch profiles" });
		await page.getByTestId("launch-project").click();
		await page.getByRole("option", { name: /apparish/ }).click();
		if (!phone) {
			await page.getByTestId("launch-machine").click();
			await page.getByRole("option", { name: /Auto \(least loaded\)/ }).click();
			await expect(page.getByTestId("launch-machine")).toContainText("Auto");
		}
		await profiles.getByRole("button", { name: "Implementer" }).click();
		await expect(
			page.getByRole("checkbox", { name: /Copy \.env files/i }),
		).toBeChecked();
		await expect(
			page.getByText(/2 \.env files detected: \.env, \.env\.local/),
		).toBeVisible();
		if (phone) {
			const promptBox = page.getByRole("textbox", { name: "First message" });
			await promptBox.fill("Verify Duo unfold");
			await page.setViewportSize(VIEWPORTS.duoInner);
			await expect(promptBox).toHaveValue("Verify Duo unfold");
			await expectNoHorizontalOverflow(page);
		} else {
			await profiles.getByRole("button", { name: "Quick Fix" }).click();
			await expect(page.getByTestId("launch-workspace")).toContainText(
				"Current checkout",
			);
		}
	});

	test("Lineage, Scripts, Fork, Checkpoints rewind, manage_agent card, Archive, and Settings", async ({
		page,
		request,
	}) => {
		const phone = isPhone();
		if (phone) await page.setViewportSize(VIEWPORTS.mini);
		await withMockSession(page, request);
		const codexId = await agentId(
			request,
			"name=codex@apparish machine=studio",
		);
		const titleLoc = () =>
			phone
				? page.locator(".p-nav-title h1").last()
				: page.locator(".session-header h1");
		await page.evaluate((id) => {
			location.hash = `#/a/${encodeURIComponent(id)}`;
		}, codexId);
		await page
			.getByRole("button", { name: /Forked from apparish-auth/ })
			.click();
		await expect(titleLoc()).toHaveText("apparish-auth");
		await page.evaluate((id) => {
			location.hash = `#/a/${encodeURIComponent(id)}`;
		}, codexId);

		if (phone) {
			await page.getByRole("button", { name: "More" }).last().click();
			await page.getByRole("menuitem", { name: "Scripts" }).click();
		} else
			await page
				.locator(".session-header")
				.getByRole("button", { name: "Scripts" })
				.click();
		const scripts = phone
			? page.getByTestId("control-scripts-sheet")
			: page.getByRole("dialog", { name: /Scripts · codex@apparish/ });
		await scripts.getByRole("button", { name: "Run" }).first().click();
		await expect(scripts.getByText("Exit 0")).toBeVisible();
		await scripts.getByRole("button", { name: "Close" }).click();

		if (phone) {
			await page.getByRole("button", { name: "More" }).last().click();
			await page
				.getByRole("menuitem", { name: "Checkpoints & rewind" })
				.click();
		} else
			await page
				.locator(".session-header")
				.getByRole("button", { name: "Checkpoints" })
				.click();
		const cp = phone
			? page.getByTestId("control-checkpoints-sheet")
			: page.getByRole("dialog", { name: /Checkpoints · codex@apparish/ });
		await cp.getByLabel("Checkpoint label").fill("Snapshot");
		await cp.getByRole("button", { name: "Create checkpoint" }).click();
		await expect(cp.getByText("Snapshot")).toBeVisible();
		const target = cp
			.locator(".ctrl-script-card")
			.filter({ hasText: "cp_codex_1" });
		await target.getByRole("button", { name: "Rewind files" }).click();
		await target.getByRole("button", { name: "Confirm rewind" }).click();
		await expect(
			cp.getByText("pre-restore backup (before cp_codex_1)"),
		).toBeVisible();
		await cp
			.locator(".ctrl-script-card")
			.filter({ hasText: "cp_codex_2" })
			.getByRole("button", { name: "Fork from here" })
			.click();
		const forkCp = phone
			? page.getByTestId("control-fork-sheet")
			: page.getByRole("dialog", { name: /Fork · codex@apparish/ });
		await forkCp
			.getByLabel("Agent name")
			.fill(phone ? "codex-mobile-cp-fork" : "codex-cp-fork");
		await forkCp.getByRole("button", { name: /Fork agent/ }).click();
		await expect(titleLoc()).toHaveText(
			phone ? "codex-mobile-cp-fork" : "codex-cp-fork",
		);
		if (phone) {
			await page.evaluate(() => {
				location.hash = "#/";
			});
			await page
				.getByRole("button", { name: "Unarchive billing-cleanup", exact: true })
				.click();
			await expect(
				page.getByRole("button", { name: /Archived \(/ }),
			).toHaveCount(0);
			return;
		}

		await mockPost(request, "manage-agent-approval", {
			agent: "apparish-auth",
		});
		const authId = await agentId(request, "name=apparish-auth machine=studio");
		await page.evaluate((id) => {
			location.hash = `#/a/${encodeURIComponent(id)}`;
		}, authId);
		await expect(
			page
				.getByRole("article", { name: /pulsar\.manage_agent/ })
				.getByText("agent:codex@apparish"),
		).toBeVisible();
		await page.getByRole("button", { name: /^Changes/ }).click();
		const strip = page
			.getByRole("complementary", { name: "Changes" })
			.locator(".cv-obs");
		await expect(strip.getByText("cp_auth_1")).toBeVisible();
		await strip.locator("a.cv-obs-jump").first().click();
		await expect(page).toHaveURL(/\?e=/);

		await page.getByRole("button", { name: "Settings", exact: true }).click();
		const dialog = page.getByRole("dialog", { name: "Settings" });
		await dialog.getByRole("radio", { name: /Auto-owned/ }).check();
		await dialog.getByRole("button", { name: "Save policy" }).click();
		await expect(page.getByText("Agent control policy updated")).toBeVisible();
		await dialog.getByRole("button", { name: "New profile" }).click();
		await dialog.getByLabel("Profile name").fill("Nightly Verifier");
		await dialog.getByRole("button", { name: "Save profile" }).click();
		await expect(dialog.getByText("Nightly Verifier")).toBeVisible();
		await dialog
			.getByRole("button", { name: "Delete profile Nightly Verifier" })
			.click();
		await expect(dialog.getByText("Nightly Verifier")).toHaveCount(0);
	});

	test("Rolling summaries appear on Home", async ({ page }) => {
		await page.setViewportSize(isPhone() ? VIEWPORTS.mini : VIEWPORTS.desktop);
		await ready(page);
		await expect(
			page
				.getByText("Auditing billing webhook idempotency & PR #1402 edge cases")
				.first(),
		).toBeVisible();
	});
});
