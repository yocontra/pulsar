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

test.describe("M2 mobile Observatory checkpoints, summaries & responsive widths", () => {
	test("Mobile Home renders rolling summaries cleanly across 375px, 466px, 626px, 820px", async ({
		page,
		request,
	}) => {
		const codexRes = await request.get(
			`/api/v1/agents?selector=${encodeURIComponent("name=codex@apparish machine=studio")}`,
			{ headers: { "X-Pulsar": "1" } },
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
		for (const [width, height] of [
			[375, 812],
			[466, 678],
			[626, 890],
			[820, 1024],
		] as const) {
			await page.setViewportSize({ width, height });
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

	test("Checkpoints & rewind sheet CRUD, turn action, and fork from checkpoint", async ({
		page,
		request,
	}) => {
		await page.setViewportSize({ width: 375, height: 812 });
		await withMockSession(page, request);
		const codexId = await agentId(
			request,
			"name=codex@apparish machine=studio",
		);
		await page.evaluate((id) => {
			location.hash = `#/a/${encodeURIComponent(id)}`;
		}, codexId);
		await expect(page.locator(".p-nav-title h1")).toHaveText("codex@apparish");

		// Open Checkpoints & rewind from More (•••) menu.
		await page.getByRole("button", { name: "More" }).last().click();
		await page.getByRole("menuitem", { name: "Checkpoints & rewind" }).click();
		const sheet = page.getByTestId("control-checkpoints-sheet");
		await expect(sheet).toBeVisible();
		await expect(sheet.getByText("cp_codex_2")).toBeVisible();
		await expect(sheet.getByText("cp_codex_1")).toBeVisible();
		await expectNoHorizontalOverflow(page);

		// Touch target size check (>= 44px on coarse pointer controls).
		const createBtn = sheet.getByRole("button", { name: "Create checkpoint" });
		const box = await createBtn.boundingBox();
		expect(box?.height ?? 0).toBeGreaterThanOrEqual(44);

		// Create checkpoint.
		await sheet.getByLabel("Checkpoint label").fill("Mobile snapshot");
		await createBtn.click();
		await expect(sheet.getByText("Mobile snapshot")).toBeVisible();

		// Two-step rewind creates backup checkpoint.
		const targetCard = sheet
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
			sheet.getByText("pre-restore backup (before cp_codex_1)"),
		).toBeVisible();

		// Fork from checkpoint opens Fork sheet pre-filled with ref.
		const forkCard = sheet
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

		// Navigate back to codex@apparish and trigger Checkpoints from turn long-press/contextmenu.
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
		await expect(page.getByTestId("control-checkpoints-sheet")).toBeVisible();
		await expectNoHorizontalOverflow(page);

		await request.post("/api/v1/__mock/realtime", {
			headers: { "X-Pulsar": "1" },
			data: { action: "restore" },
		});
	});
});
