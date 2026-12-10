import { agentId, expect, ready, test } from "./fixtures.ts";
import {
	expectNoHorizontalOverflow,
	H,
	restoreMock,
	VIEWPORTS,
	withMockSession,
} from "./helpers.ts";

test.describe("Agent control & checkpoints (phone, Duo & iPad)", () => {
	test.afterEach(async ({ request }) => {
		await restoreMock(request);
	});

	test("Home shows Archived + rolling summaries cleanly across 375px, 466px, 626px, 820px", async ({
		page,
		request,
	}) => {
		const codexRes = await request.get(
			`/api/v1/agents?selector=${encodeURIComponent("name=codex@apparish machine=studio")}`,
			{ headers: H },
		);
		expect(codexRes.ok()).toBe(true);
		const codexAgent = ((await codexRes.json()) as { items: { id: string }[] })
			.items[0]!;
		await page.route("**/api/v1/recent*", async (route) => {
			const res = await route.fetch();
			const body = (await res.json()) as { items: { id: string }[] };
			await route.fulfill({
				response: res,
				json: {
					items: [
						codexAgent,
						...body.items.filter((x) => x.id !== codexAgent.id),
					].slice(0, 10),
				},
			});
		});

		for (const vp of [
			VIEWPORTS.mini,
			VIEWPORTS.duoCover,
			VIEWPORTS.duoInner,
			VIEWPORTS.ipad,
		]) {
			await page.setViewportSize(vp);
			await ready(page);
			await expect(
				page
					.getByText(
						"Auditing billing webhook idempotency & PR #1402 edge cases",
					)
					.first(),
			).toBeVisible();
			await expectNoHorizontalOverflow(page);
		}
		await page.unroute("**/api/v1/recent*");
	});

	test("Archived section, Agent bar lineage, Scripts sheet & Checkpoints rewind sheet", async ({
		page,
		request,
	}) => {
		await page.setViewportSize(VIEWPORTS.mini);
		await withMockSession(page, request);
		await expectNoHorizontalOverflow(page);

		const archivedBtn = page.getByRole("button", { name: /Archived \(1\)/ });
		await expect(archivedBtn).toBeVisible();
		await archivedBtn.click();
		await expect(page.getByText("billing-cleanup")).toBeVisible();

		const codexId = await agentId(
			request,
			"name=codex@apparish machine=studio",
		);
		await page.evaluate((id) => {
			location.hash = `#/a/${encodeURIComponent(id)}`;
		}, codexId);

		await expect(page.locator(".p-nav-title h1")).toHaveText("codex@apparish");
		await expectNoHorizontalOverflow(page);

		const lineagePill = page.getByRole("button", {
			name: /Forked from apparish-auth/,
		});
		await expect(lineagePill).toBeVisible();
		await lineagePill.click();
		await expect(page.locator(".p-nav-title h1").last()).toHaveText(
			"apparish-auth",
		);

		// Navigate back to codex@apparish and run Scripts from More (•••) sheet.
		await page.evaluate((id) => {
			location.hash = `#/a/${encodeURIComponent(id)}`;
		}, codexId);
		await expect(page.locator(".p-nav-title h1").last()).toHaveText(
			"codex@apparish",
		);

		await page.getByRole("button", { name: "More" }).last().click();
		await page.getByRole("menuitem", { name: "Scripts" }).click();
		const scriptsSheet = page.getByTestId("control-scripts-sheet");
		await expect(scriptsSheet).toBeVisible();
		await scriptsSheet.getByRole("button", { name: "Run" }).first().click();
		await expect(scriptsSheet.getByText("Exit 0")).toBeVisible();
		await scriptsSheet.getByRole("button", { name: "Close" }).click();

		// Open Checkpoints & rewind from More (•••) menu.
		await page.getByRole("button", { name: "More" }).last().click();
		await page.getByRole("menuitem", { name: "Checkpoints & rewind" }).click();
		const cpSheet = page.getByTestId("control-checkpoints-sheet");
		await expect(cpSheet).toBeVisible();
		await expect(cpSheet.getByText("cp_codex_2")).toBeVisible();
		await expect(cpSheet.getByText("cp_codex_1")).toBeVisible();
		await expectNoHorizontalOverflow(page);

		const createBtn = cpSheet.getByRole("button", {
			name: "Create checkpoint",
		});
		const box = await createBtn.boundingBox();
		expect(box?.height ?? 0).toBeGreaterThanOrEqual(44);

		await cpSheet.getByLabel("Checkpoint label").fill("Mobile snapshot");
		await createBtn.click();
		await expect(cpSheet.getByText("Mobile snapshot")).toBeVisible();

		const targetCard = cpSheet
			.locator(".ctrl-script-card")
			.filter({ hasText: "cp_codex_1" });
		await targetCard.getByRole("button", { name: "Rewind files" }).click();
		await expect(
			targetCard.getByText(
				"A pre-restore backup checkpoint will be saved before rewriting files.",
			),
		).toBeVisible();
		await targetCard.getByRole("button", { name: "Confirm rewind" }).click();
		await expect(
			cpSheet.getByText("pre-restore backup (before cp_codex_1)"),
		).toBeVisible();

		const forkCard = cpSheet
			.locator(".ctrl-script-card")
			.filter({ hasText: "cp_codex_2" });
		await forkCard.getByRole("button", { name: "Fork from here" }).click();
		const forkSheet = page.getByTestId("control-fork-sheet");
		await expect(forkSheet).toBeVisible();
		await expect(
			forkSheet.getByText("From checkpoint cp_codex_2"),
		).toBeVisible();
		await forkSheet.getByLabel("Agent name").fill("codex-mobile-cp-fork");
		await forkSheet.getByRole("button", { name: /Fork agent/ }).click();
		await expect(page.locator(".p-nav-title h1").last()).toHaveText(
			"codex-mobile-cp-fork",
		);

		// Turn contextmenu -> Checkpoints on codex@apparish.
		await page.evaluate((id) => {
			location.hash = `#/a/${encodeURIComponent(id)}`;
		}, codexId);
		await expect(page.locator(".p-nav-title h1").last()).toHaveText(
			"codex@apparish",
		);
		await page
			.locator(".ds-turn[data-msg-id]:not([data-msg-id^='local:'])")
			.last()
			.dispatchEvent("contextmenu");
		await page.getByText("Checkpoints", { exact: true }).click();
		await expect(cpSheet).toBeVisible();
		await expectNoHorizontalOverflow(page);
		await cpSheet.getByRole("button", { name: "Close" }).click();

		// Unarchive billing-cleanup cleanly from Home.
		await page.evaluate(() => {
			location.hash = "#/";
		});
		await page
			.getByRole("button", { name: "Unarchive billing-cleanup", exact: true })
			.click();
		await expect(page.getByRole("button", { name: /Archived \(/ })).toHaveCount(
			0,
		);
	});

	test("Launch Draft preserves fold state across iPhone Duo resize and Settings shows Control Policy & Profiles", async ({
		page,
		request,
	}) => {
		await page.setViewportSize(VIEWPORTS.duoCover);
		await withMockSession(page, request);
		await page.evaluate(() => {
			location.hash = "#/new";
		});

		const profiles = page.getByRole("group", { name: "Launch profiles" });
		await expect(profiles).toBeVisible();
		await page.getByTestId("launch-project").click();
		await page.getByRole("option", { name: /apparish/ }).click();

		await profiles.getByRole("button", { name: "Implementer" }).click();
		await expect(
			page.getByRole("checkbox", { name: /Copy \.env files/i }),
		).toBeChecked();
		await expect(
			page.getByText(/2 \.env files detected: \.env, \.env\.local/),
		).toBeVisible();

		const promptBox = page.getByRole("textbox", { name: "First message" });
		const draftText = "Verify iPhone Duo unfold continuity";
		await promptBox.fill(draftText);
		await expectNoHorizontalOverflow(page);

		// Unfold Duo outer (466x678) -> inner portrait (626x890) -> refold.
		await page.setViewportSize(VIEWPORTS.duoInner);
		await expect(promptBox).toHaveValue(draftText);
		await expect(
			page.getByRole("checkbox", { name: /Copy \.env files/i }),
		).toBeChecked();
		await expectNoHorizontalOverflow(page);

		await page.setViewportSize(VIEWPORTS.duoCover);
		await expect(promptBox).toHaveValue(draftText);
		await expectNoHorizontalOverflow(page);

		// Settings tab renders Control Policy and Profiles without horizontal overflow.
		await page.evaluate(() => {
			location.hash = "#/";
		});
		await page.getByTestId("tab-settings").click();
		await expect(page.getByText("Agent control policy")).toBeVisible();
		await expect(page.getByText("Implementer", { exact: true })).toBeVisible();
		await expectNoHorizontalOverflow(page);
	});
});
