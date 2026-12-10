import { agentId, expect, ready, test } from "./fixtures.ts";
import {
	expectNoHorizontalOverflow,
	H,
	restoreMock,
	VIEWPORTS,
	withMockSession,
} from "./helpers.ts";

test.describe("Agent control, checkpoints & attribution (desktop)", () => {
	test.afterEach(async ({ request }) => {
		await restoreMock(request);
	});

	test("Launch Draft supports profile chips, Auto machine, and .env file hints", async ({
		page,
		request,
	}) => {
		await withMockSession(page, request);
		await page.goto("/#/new");

		const profiles = page.getByRole("group", { name: "Launch profiles" });
		await expect(profiles).toBeVisible();

		await page.getByTestId("launch-project").click();
		await page.getByRole("option", { name: /apparish/ }).click();

		await page.getByTestId("launch-machine").click();
		await page.getByRole("option", { name: /Auto \(least loaded\)/ }).click();
		await expect(page.getByTestId("launch-machine")).toContainText("Auto");

		await profiles.getByRole("button", { name: "Implementer" }).click();
		await expect(page.getByTestId("launch-workspace")).toContainText(
			"New worktree",
		);
		await expect(page.getByTestId("launch-harness")).toContainText(
			"Claude Code",
		);
		const copyEnv = page.getByRole("checkbox", { name: /Copy \.env files/i });
		await expect(copyEnv).toBeChecked();
		await expect(
			page.getByText(/2 \.env files detected: \.env, \.env\.local/),
		).toBeVisible();

		await profiles.getByRole("button", { name: "Quick Fix" }).click();
		await expect(page.getByTestId("launch-workspace")).toContainText(
			"Current checkout",
		);
		await profiles.getByRole("button", { name: "Custom / None" }).click();
		await expect(
			profiles.getByRole("button", { name: "Custom / None" }),
		).toHaveCount(0);
	});

	test("Session Header lineage pill, Scripts runner, Fork modal, Checkpoints rewind, and manage_agent cards", async ({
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
		const lineagePill = header.getByRole("button", {
			name: /Forked from apparish-auth/,
		});
		await expect(lineagePill).toBeVisible();
		await lineagePill.click();
		await expect(header.locator("h1")).toHaveText("apparish-auth");

		// Navigate back to codex@apparish and run Scripts + Fork.
		await page.evaluate((id) => {
			location.hash = `#/a/${encodeURIComponent(id)}`;
		}, codexId);
		await expect(header.locator("h1")).toHaveText("codex@apparish");

		await header.getByRole("button", { name: "Scripts" }).click();
		const scriptsDialog = page.getByRole("dialog", {
			name: /Scripts · codex@apparish/,
		});
		await expect(scriptsDialog).toBeVisible();
		await expect(scriptsDialog.getByText("bun test")).toBeVisible();
		await scriptsDialog.getByRole("button", { name: "Run" }).first().click();
		await expect(scriptsDialog.getByText("Exit 0")).toBeVisible();
		await expect(scriptsDialog.getByText(/\$ bun test/)).toBeVisible();
		await scriptsDialog.getByRole("button", { name: "Close" }).click();

		await header.getByRole("button", { name: "Fork", exact: true }).click();
		const forkDialog = page.getByRole("dialog", {
			name: /Fork · codex@apparish/,
		});
		await expect(forkDialog).toBeVisible();
		await forkDialog.getByLabel("Agent name").fill("codex-e2e-fork");
		await forkDialog.getByRole("button", { name: /Fork agent/ }).click();
		await expect(header.locator("h1")).toHaveText("codex-e2e-fork");
		await expect(
			header.getByRole("button", { name: /Forked from codex@apparish/ }),
		).toBeVisible();

		// Open Checkpoints modal from SessionHeader on codex@apparish.
		await page.evaluate((id) => {
			location.hash = `#/a/${encodeURIComponent(id)}`;
		}, codexId);
		await expect(header.locator("h1")).toHaveText("codex@apparish");

		await header.getByRole("button", { name: "Checkpoints" }).click();
		const cpDialog = page.getByRole("dialog", {
			name: /Checkpoints · codex@apparish/,
		});
		await expect(cpDialog).toBeVisible();
		await expect(cpDialog.getByText("cp_codex_2")).toBeVisible();
		await expect(cpDialog.getByText("cp_codex_1")).toBeVisible();
		await expect(
			cpDialog.getByText("After webhook idempotency guard"),
		).toBeVisible();

		await cpDialog.getByLabel("Checkpoint label").fill("Before API cleanup");
		await cpDialog.getByRole("button", { name: "Create checkpoint" }).click();
		await expect(cpDialog.getByText("Before API cleanup")).toBeVisible();

		const targetCard = cpDialog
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
			cpDialog.getByText("pre-restore backup (before cp_codex_1)"),
		).toBeVisible();

		const forkCard = cpDialog
			.locator(".ctrl-script-card")
			.filter({ hasText: "cp_codex_2" });
		await forkCard.getByRole("button", { name: "Fork from here" }).click();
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

		// Open Checkpoints from a turn action on codex@apparish.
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
		await expect(cpDialog).toBeVisible();
		await cpDialog.getByRole("button", { name: "Close" }).click();

		// Verify pulsar.manage_agent fork & restore approval cards.
		const seedFork = await request.post(
			"/api/v1/__mock/manage-agent-approval",
			{
				headers: H,
				data: { agent: "apparish-auth" },
			},
		);
		expect(seedFork.ok()).toBe(true);
		const authId = await agentId(request, "name=apparish-auth machine=studio");
		await page.evaluate((id) => {
			location.hash = `#/a/${encodeURIComponent(id)}`;
		}, authId);
		const card = page.getByRole("article", { name: /pulsar\.manage_agent/ });
		await expect(card.getByText("agent:codex@apparish")).toBeVisible();
		await expect(
			card.getByText("Verify edge cases on a fresh branch"),
		).toBeVisible();

		const seedRestore = await request.post(
			"/api/v1/__mock/manage-agent-approval",
			{
				headers: H,
				data: {
					agent: "apparish-auth",
					input: {
						action: "restore",
						target: "agent:codex@apparish",
						ref: "cp_codex_2",
						label: "After webhook idempotency guard",
					},
				},
			},
		);
		expect(seedRestore.ok()).toBe(true);
		await page.evaluate((id) => {
			location.hash = `#/a/${encodeURIComponent(id)}`;
		}, authId);
		await expect(card.getByText("restore", { exact: true })).toBeVisible();
		await expect(card.getByText("cp_codex_2")).toBeVisible();
		await expect(
			card.getByText("After webhook idempotency guard"),
		).toBeVisible();
	});

	test("Rolling summaries on Home & Catch Up and ChangesPanel commit attribution", async ({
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
		for (const width of [
			VIEWPORTS.desktop.width,
			VIEWPORTS.compactDesktop.width,
		]) {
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

		// ChangesPanel Checkpoints & commits strip
		await page.setViewportSize(VIEWPORTS.desktop);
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

		const jump = strip.locator("a.cv-obs-jump").first();
		await expect(jump).toHaveAttribute("href", /\?e=/);
		await jump.click();
		await expect(page).toHaveURL(/\?e=/);
		await expectNoHorizontalOverflow(page);

		await strip.locator("summary").click();
		await expect(strip).not.toHaveAttribute("open", "");
		await page.setViewportSize(VIEWPORTS.compactDesktop);
		await expectNoHorizontalOverflow(page);
	});

	test("Tree Archived (N) section, Archive/Unarchive round-trip, and Settings Policy & Profiles CRUD", async ({
		page,
		request,
	}) => {
		await withMockSession(page, request);
		const archivedBtn = page.getByRole("button", { name: /Archived \(1\)/ });
		await expect(archivedBtn).toBeVisible();
		await archivedBtn.click();
		await expect(page.getByText("billing-cleanup")).toBeVisible();
		await page
			.getByRole("button", { name: "Unarchive billing-cleanup" })
			.click();
		await expect(page.getByRole("button", { name: /Archived \(/ })).toHaveCount(
			0,
		);

		const ompId = await agentId(request, "name=omp@apparish machine=studio");
		await page.evaluate((id) => {
			location.hash = `#/a/${encodeURIComponent(id)}`;
		}, ompId);
		await page
			.locator(".session-header")
			.getByRole("button", { name: "Archive" })
			.click();
		await expect(
			page.getByRole("button", { name: /Archived \(1\)/ }),
		).toBeVisible();
		await page
			.locator(".session-header")
			.getByRole("button", { name: "Unarchive" })
			.click();

		// Settings: Agent Control Policy and Agent Profiles CRUD
		await page.getByRole("button", { name: "Settings", exact: true }).click();
		const dialog = page.getByRole("dialog", { name: "Settings" });
		await expect(dialog).toBeVisible();
		await expect(dialog.getByText("Agent control policy")).toBeVisible();

		await dialog.getByRole("radio", { name: /Auto-owned/ }).check();
		await dialog.getByRole("button", { name: "Save policy" }).click();
		await expect(page.getByText("Agent control policy updated")).toBeVisible();

		await dialog.getByRole("button", { name: "New profile" }).click();
		await dialog.getByLabel("Profile name").fill("Nightly Verifier");
		await dialog.getByLabel("Tags (comma-separated)").fill("role:verifier");
		await dialog.getByLabel("Setup command (optional)").fill("bun run test");
		await dialog.getByRole("button", { name: "Save profile" }).click();
		await expect(dialog.getByText("Nightly Verifier")).toBeVisible();

		await dialog
			.getByRole("button", { name: "Delete profile Nightly Verifier" })
			.click();
		await expect(dialog.getByText("Nightly Verifier")).toHaveCount(0);
	});
});
