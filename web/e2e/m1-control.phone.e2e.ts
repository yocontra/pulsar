import type { APIRequestContext, Page } from "@playwright/test";
import { agentId, expect, ready, test } from "./fixtures.ts";

async function withMockSession(page: Page, request: APIRequestContext) {
	await page.addInitScript(() => {
		(window as { __pulsarE2E?: object }).__pulsarE2E = {};
	});
	await ready(page);
	const res = await request.post("/api/v1/__mock/session", {
		headers: { "X-Pulsar": "1" },
	});
	expect(res.ok()).toBe(true);
	const { token } = (await res.json()) as { token: string };
	await page.evaluate((t) => {
		(
			window as unknown as {
				__pulsarE2E: { setSessionToken: (token: string) => void };
			}
		).__pulsarE2E.setSessionToken(t);
	}, token);
}

async function expectNoHorizontalOverflow(page: Page) {
	const dims = await page.evaluate(() => ({
		scroll: document.documentElement.scrollWidth,
		client: document.documentElement.clientWidth,
	}));
	expect(dims.scroll).toBeLessThanOrEqual(dims.client);
}

test.describe("M1 mobile & Duo responsive Observatory flows", () => {
	test("Home shows Archived section, Agent bar stays single-line with lineage + More actions", async ({
		page,
		request,
	}) => {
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

	test("Launch Draft preserves profile and draft across iPhone Duo outer/inner resize (466x678 <-> 626x890)", async ({
		page,
		request,
	}) => {
		await page.setViewportSize({ width: 466, height: 678 });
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

		// Unfold Duo outer (466x678) -> inner portrait (626x890).
		await page.setViewportSize({ width: 626, height: 890 });
		await expect(promptBox).toHaveValue(draftText);
		await expect(
			page.getByRole("checkbox", { name: /Copy \.env files/i }),
		).toBeChecked();
		await expectNoHorizontalOverflow(page);

		// Refold inner portrait -> outer cover (466x678).
		await page.setViewportSize({ width: 466, height: 678 });
		await expect(promptBox).toHaveValue(draftText);
		await expectNoHorizontalOverflow(page);
	});

	test("Settings tab renders Agent Control Policy and Profiles without horizontal overflow", async ({
		page,
		request,
	}) => {
		await withMockSession(page, request);
		await page.getByTestId("tab-settings").click();
		await expect(page.getByText("Agent control policy")).toBeVisible();
		await expect(page.getByText("Implementer", { exact: true })).toBeVisible();
		await expectNoHorizontalOverflow(page);
	});
});
