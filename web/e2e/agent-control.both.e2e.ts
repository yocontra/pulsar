import { agentId, expect, ready, test } from "./fixtures.ts";
import {
	apiGet,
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

	test("Launch Draft supports profile chips, Auto machine, .env hints, and fold continuity", async ({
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
		await expect(profiles).toBeVisible();
		await page.getByTestId("launch-project").click();
		await page.getByRole("option", { name: /apparish/ }).click();
		if (!phone) {
			await page.getByTestId("launch-machine").click();
			await page.getByRole("option", { name: /Auto \(least loaded\)/ }).click();
			await expect(page.getByTestId("launch-machine")).toContainText("Auto");
		}
		await profiles.getByRole("button", { name: "Implementer" }).click();
		const copyEnv = page.getByRole("checkbox", { name: /Copy \.env files/i });
		await expect(copyEnv).toBeChecked();
		await expect(
			page.getByText(/2 \.env files detected: \.env, \.env\.local/),
		).toBeVisible();
		if (phone) {
			const promptBox = page.getByRole("textbox", { name: "First message" });
			await promptBox.fill("Verify Duo unfold");
			await page.setViewportSize(VIEWPORTS.duoInner);
			await expect(promptBox).toHaveValue("Verify Duo unfold");
			await expectNoHorizontalOverflow(page);
			await page.getByTestId("tab-settings").click();
			await expect(page.getByText("Agent control policy")).toBeVisible();
			return;
		}
		await profiles.getByRole("button", { name: "Quick Fix" }).click();
		await expect(page.getByTestId("launch-workspace")).toContainText(
			"Current checkout",
		);
		await profiles.getByRole("button", { name: "Custom / None" }).click();
		await expect(
			profiles.getByRole("button", { name: "Custom / None" }),
		).toHaveCount(0);
	});

	test("Session lineage pill, Scripts runner, Fork, Checkpoints rewind, and manage_agent cards", async ({
		page,
		request,
	}) => {
		const phone = isPhone();
		if (phone) await page.setViewportSize(VIEWPORTS.mini);
		await withMockSession(page, request);
		if (phone) {
			await page.getByRole("button", { name: /Archived \(1\)/ }).click();
			await expect(page.getByText("billing-cleanup")).toBeVisible();
		}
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
		await expect(titleLoc()).toHaveText("codex@apparish");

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
		} else {
			await page
				.locator(".session-header")
				.getByRole("button", { name: "Scripts" })
				.click();
		}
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
		} else {
			await page
				.locator(".session-header")
				.getByRole("button", { name: "Fork", exact: true })
				.click();
			const forkDialog = page.getByRole("dialog", {
				name: /Fork · codex@apparish/,
			});
			await forkDialog.getByLabel("Agent name").fill("codex-e2e-fork");
			await forkDialog.getByRole("button", { name: /Fork agent/ }).click();
			await expect(titleLoc()).toHaveText("codex-e2e-fork");
			await page.evaluate((id) => {
				location.hash = `#/a/${encodeURIComponent(id)}`;
			}, codexId);
			await page
				.locator(".session-header")
				.getByRole("button", { name: "Checkpoints" })
				.click();
		}
		const cp = phone
			? page.getByTestId("control-checkpoints-sheet")
			: page.getByRole("dialog", { name: /Checkpoints · codex@apparish/ });
		await expect(cp.getByText("cp_codex_2")).toBeVisible();
		await cp.getByLabel("Checkpoint label").fill("Snapshot");
		await cp.getByRole("button", { name: "Create checkpoint" }).click();
		await expect(cp.getByText("Snapshot")).toBeVisible();

		const targetCard = cp
			.locator(".ctrl-script-card")
			.filter({ hasText: "cp_codex_1" });
		await targetCard.getByRole("button", { name: "Rewind files" }).click();
		await targetCard.getByRole("button", { name: "Confirm rewind" }).click();
		await expect(
			cp.getByText("pre-restore backup (before cp_codex_1)"),
		).toBeVisible();

		await cp
			.locator(".ctrl-script-card")
			.filter({ hasText: "cp_codex_2" })
			.getByRole("button", { name: "Fork from here" })
			.click();
		const forkFromCp = phone
			? page.getByTestId("control-fork-sheet")
			: page.getByRole("dialog", { name: /Fork · codex@apparish/ });
		await forkFromCp
			.getByLabel("Agent name")
			.fill(phone ? "codex-mobile-cp-fork" : "codex-cp-fork");
		await forkFromCp.getByRole("button", { name: /Fork agent/ }).click();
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
		const card = page.getByRole("article", { name: /pulsar\.manage_agent/ });
		await expect(card.getByText("agent:codex@apparish")).toBeVisible();
	});

	test("Rolling summaries on Home & Catch Up and ChangesPanel commit attribution", async ({
		page,
		request,
	}) => {
		const phone = isPhone();
		const { items } = await apiGet<{ items: { id: string }[] }>(
			request,
			`/api/v1/agents?selector=${encodeURIComponent("name=codex@apparish machine=studio")}`,
		);
		const codexAgent = items[0]!;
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
		await page.setViewportSize(phone ? VIEWPORTS.mini : VIEWPORTS.desktop);
		await ready(page);
		await expect(
			page
				.getByText("Auditing billing webhook idempotency & PR #1402 edge cases")
				.first(),
		).toBeVisible();
		await expectNoHorizontalOverflow(page);
		await page.unroute("**/api/v1/recent*");
		if (phone) return;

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
			await route.fulfill({
				response: res,
				json: {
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
		await page.unroute("**/api/v1/catch-up");

		const authId = await agentId(request, "name=apparish-auth machine=studio");
		await page.evaluate((id) => {
			location.hash = `#/a/${encodeURIComponent(id)}`;
		}, authId);
		await page.getByRole("button", { name: /^Changes/ }).click();
		const strip = page
			.getByRole("complementary", { name: "Changes" })
			.locator(".cv-obs");
		await expect(strip.getByText("cp_auth_1")).toBeVisible();
		await expect(strip.getByText("c81f3a9").first()).toBeVisible();
		await strip.locator("a.cv-obs-jump").first().click();
		await expect(page).toHaveURL(/\?e=/);
	});

	test("Archive/Unarchive round-trip and Settings Policy & Profiles CRUD", async ({
		page,
		request,
	}) => {
		test.skip(isPhone(), "desktop only");
		await withMockSession(page, request);
		await page.getByRole("button", { name: /Archived \(1\)/ }).click();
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

		await page.getByRole("button", { name: "Settings", exact: true }).click();
		const dialog = page.getByRole("dialog", { name: "Settings" });
		await dialog.getByRole("radio", { name: /Auto-owned/ }).check();
		await dialog.getByRole("button", { name: "Save policy" }).click();
		await expect(page.getByText("Agent control policy updated")).toBeVisible();

		await dialog.getByRole("button", { name: "New profile" }).click();
		await dialog.getByLabel("Profile name").fill("Nightly Verifier");
		await dialog.getByLabel("Tags (comma-separated)").fill("role:verifier");
		await dialog.getByRole("button", { name: "Save profile" }).click();
		await expect(dialog.getByText("Nightly Verifier")).toBeVisible();
		await dialog
			.getByRole("button", { name: "Delete profile Nightly Verifier" })
			.click();
		await expect(dialog.getByText("Nightly Verifier")).toHaveCount(0);
	});
});
