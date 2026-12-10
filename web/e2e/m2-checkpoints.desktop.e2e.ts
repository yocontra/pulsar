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

test.describe("M2 desktop Observatory checkpoints, summaries & attribution", () => {
	test("Flight Deck and Catch Up display rolling summaries without overflow at 1180px & 1440px", async ({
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
		for (const width of [1440, 1180]) {
			await page.setViewportSize({ width, height: 900 });
			await ready(page);
			await expect(
				page.getByText(
					"Auditing billing webhook idempotency & PR #1402 edge cases",
				),
			).toBeVisible();
			await expectNoHorizontalOverflow(page);
		}
		await page.unroute("**/api/v1/recent*");

		const ompId = await agentId(request, "name=omp@apparish machine=studio");
		await page.route("**/api/v1/catch-up", async (route) => {
			if (route.request().method() !== "GET") return route.continue();
			const res = await route.fetch();
			const body = (await res.json()) as {
				requests: unknown[];
				items: {
					id: string;
					name: string;
					project: string;
					machine: string;
					at: number;
					text: string;
					files: number;
				}[];
			};
			const hasSummary = body.items.some(
				(x) => x.text === "Completed session routing cleanup on main",
			);
			await route.fulfill({
				response: res,
				json: hasSummary
					? body
					: {
							...body,
							items: [
								{
									id: ompId,
									name: "omp@apparish",
									project: "apparish",
									machine: "studio",
									at: Date.now(),
									text: "Completed session routing cleanup on main",
									files: 0,
								},
								...body.items,
							],
						},
			});
		});
		await page.goto("/#/catch-up");
		await expect(
			page.getByText("Completed session routing cleanup on main"),
		).toBeVisible();
		await expectNoHorizontalOverflow(page);
		await page.unroute("**/api/v1/catch-up");
	});

	test("Checkpoints modal CRUD, two-step rewind backup, fork from checkpoint, turn action, and approval card", async ({
		page,
		request,
	}) => {
		await withMockSession(page, request);
		const codexId = await agentId(
			request,
			"name=codex@apparish machine=studio",
		);
		await page.evaluate((id) => {
			location.hash = `#/a/${encodeURIComponent(id)}`;
		}, codexId);

		const header = page.locator(".session-header");
		await expect(header.locator("h1")).toHaveText("codex@apparish");

		// Open Checkpoints modal from SessionHeader.
		await header.getByRole("button", { name: "Checkpoints" }).click();
		const dialog = page.getByRole("dialog", {
			name: /Checkpoints · codex@apparish/,
		});
		await expect(dialog).toBeVisible();
		await expect(dialog.getByText("cp_codex_2")).toBeVisible();
		await expect(dialog.getByText("cp_codex_1")).toBeVisible();
		await expect(
			dialog.getByText("After webhook idempotency guard"),
		).toBeVisible();

		// Create a new checkpoint with an optional label.
		await dialog.getByLabel("Checkpoint label").fill("Before API cleanup");
		await dialog.getByRole("button", { name: "Create checkpoint" }).click();
		await expect(dialog.getByText("Before API cleanup")).toBeVisible();

		// Two-step inline confirm for Rewind files creates a pre-restore backup checkpoint.
		const targetCard = dialog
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
			dialog.getByText("pre-restore backup (before cp_codex_1)"),
		).toBeVisible();

		// Fork from checkpoint switches straight to Fork panel pre-filled with ref.
		const forkCard = dialog
			.locator(".ctrl-script-card")
			.filter({ hasText: "cp_codex_2" });
		await forkCard.getByRole("button", { name: "Fork from here" }).click();
		const forkDialog = page.getByRole("dialog", {
			name: /Fork · codex@apparish/,
		});
		await expect(forkDialog).toBeVisible();
		await expect(
			forkDialog.getByText("From checkpoint cp_codex_2"),
		).toBeVisible();
		await forkDialog.getByLabel("Agent name").fill("codex-cp-fork");
		await forkDialog.getByRole("button", { name: /Fork agent/ }).click();
		await expect(header.locator("h1")).toHaveText("codex-cp-fork");
		await expect(
			header.getByRole("button", { name: /Forked from codex@apparish/ }),
		).toBeVisible();

		// Navigate back to codex@apparish and open Checkpoints from a turn action.
		await page.evaluate((id) => {
			location.hash = `#/a/${encodeURIComponent(id)}`;
		}, codexId);
		await expect(header.locator("h1")).toHaveText("codex@apparish");
		const messageId = await page
			.locator(".ds-turn--assistant:has(.ds-parts p)")
			.last()
			.getAttribute("data-msg-id");
		const turn = page.locator(`[data-msg-id=${JSON.stringify(messageId)}]`);
		await turn.hover();
		await turn
			.getByRole("button", { name: "Checkpoints", exact: true })
			.click();
		await expect(
			page.getByRole("dialog", { name: /Checkpoints · codex@apparish/ }),
		).toBeVisible();
		await page
			.getByRole("dialog", { name: /Checkpoints · codex@apparish/ })
			.getByRole("button", { name: "Close" })
			.click();

		// Verify pulsar.manage_agent approval card renders ref and label pills cleanly.
		const seed = await request.post("/api/v1/__mock/manage-agent-approval", {
			headers: { "X-Pulsar": "1" },
			data: {
				agent: "apparish-auth",
				input: {
					action: "restore",
					target: "agent:codex@apparish",
					ref: "cp_codex_2",
					label: "After webhook idempotency guard",
				},
			},
		});
		expect(seed.ok()).toBe(true);
		const authId = await agentId(request, "name=apparish-auth machine=studio");
		await page.evaluate((id) => {
			location.hash = `#/a/${encodeURIComponent(id)}`;
		}, authId);
		const card = page.getByRole("article", { name: /pulsar\.manage_agent/ });
		await expect(card.getByText("restore", { exact: true })).toBeVisible();
		await expect(card.getByText("cp_codex_2")).toBeVisible();
		await expect(
			card.getByText("After webhook idempotency guard"),
		).toBeVisible();

		await request.post("/api/v1/__mock/realtime", {
			headers: { "X-Pulsar": "1" },
			data: { action: "restore" },
		});
	});

	test("ChangesPanel Checkpoints & commits strip displays attributed commits and jump links", async ({
		page,
		request,
	}) => {
		await page.setViewportSize({ width: 1440, height: 900 });
		await ready(page);
		const authId = await agentId(request, "name=apparish-auth machine=studio");
		await page.evaluate((id) => {
			location.hash = `#/a/${encodeURIComponent(id)}`;
		}, authId);

		await page.getByRole("button", { name: /^Changes/ }).click();
		const panel = page.getByRole("complementary", { name: "Changes" });
		await expect(panel).toBeVisible();

		const strip = panel.locator(".cv-obs");
		await expect(strip).toBeVisible();
		await expect(strip.getByText("Checkpoints & commits")).toBeVisible();
		await expect(strip.getByText("cp_auth_1")).toBeVisible();
		await expect(strip.getByText("c81f3a9").first()).toBeVisible();
		await expect(
			strip.getByText("Serialize concurrent token refresh behind Mutex"),
		).toBeVisible();

		// Jump link navigates to #/a/<agentId>?e=<eventId> and reveals the turn.
		const jump = strip.locator("a.cv-obs-jump").first();
		await expect(jump).toHaveAttribute("href", /\?e=/);
		await jump.click();
		await expect(page).toHaveURL(/\?e=/);
		await expectNoHorizontalOverflow(page);

		// Verify collapsible toggle and 1180px layout with Changes panel open.
		await strip.locator("summary").click();
		await expect(strip).not.toHaveAttribute("open", "");
		await page.setViewportSize({ width: 1180, height: 900 });
		await expectNoHorizontalOverflow(page);
	});
});
