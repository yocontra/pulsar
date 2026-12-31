import type { Page } from "@playwright/test";
import { agentId, expect, test } from "./fixtures.ts";
import {
	apiGet,
	expectNoHorizontalOverflow,
	expectToast,
	isPhone,
	mockPost,
	restoreMock,
	topPage,
	VIEWPORTS,
	withMockSession,
} from "./helpers.ts";

async function openCtrl(
	page: Page,
	phone: boolean,
	name: string,
	sheetId: string,
	dialogRe: RegExp,
	menuName = name,
) {
	if (phone) {
		await page.getByRole("button", { name: "More" }).last().click();
		await page
			.getByRole("menuitem", {
				name:
					menuName === "Scripts" || menuName.startsWith("Checkpoints")
						? "Project…"
						: "Session…",
			})
			.click();
		await page.getByRole("menuitem", { name: menuName }).click();
		return page.getByTestId(sheetId);
	}
	await page
		.locator(".session-header")
		.getByRole("button", { name: "More actions" })
		.click();
	await page.getByRole("menuitem", { name }).click();
	return page.getByRole("dialog", { name: dialogRe });
}

test.describe("Agent control, checkpoints & attribution", () => {
	test.afterEach(({ request }) => restoreMock(request));

	test("Launch Draft profile chips, Auto machine, .env hints, and fold continuity", async ({
		page,
		request,
	}) => {
		const phone = isPhone();
		if (phone) await page.setViewportSize(VIEWPORTS.duoCover);
		await withMockSession(page, request);
		await page.evaluate(() => (location.hash = "#/new"));
		const profiles = page.getByRole("group", { name: "Launch profiles" });
		await page.getByTestId("launch-project").click();
		await page.getByRole("option", { name: /apparish/ }).click();
		if (!phone) {
			await page.getByTestId("launch-machine").click();
			await page.getByRole("option", { name: /Auto \(least loaded\)/ }).click();
			// Auto picks a real machine at once, so its folders can load.
			await expect(page.getByTestId("launch-machine")).not.toContainText(
				"Auto",
			);
		}
		await profiles.getByRole("button", { name: "Implementer" }).click();
		await expect(
			page.getByRole("switch", { name: /Copy \.env files/i }),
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

	test("Lineage, rolling summaries, Scripts, Fork, Checkpoints rewind, manage_agent, Archive, and Settings", async ({
		page,
		request,
	}) => {
		const phone = isPhone();
		if (phone) await page.setViewportSize(VIEWPORTS.mini);
		const { items } = await apiGet<{ items: { id: string }[] }>(
			request,
			`/api/v1/agents?selector=${encodeURIComponent("name=codex@apparish machine=studio")}`,
		);
		const codex = items[0]!;
		const codexId = codex.id;
		await page.route("**/api/v1/recent*", async (route) => {
			const res = await route.fetch();
			const body = (await res.json()) as {
				items: { id: string; state: string }[];
			};
			await route.fulfill({
				response: res,
				json: {
					// The phone rail ranks by activity even when the server returns a different order.
					// Live row updates replace these rows with the server's, and the mock marks
					// random online agents active every 700 ms, so keep only offline ones beside
					// codex: they never overtake it.
					items: [
						{ ...codex, lastSeen: Date.now() },
						...body.items.filter(
							(x) => x.id !== codexId && x.state === "offline",
						),
					].slice(0, 10),
				},
			});
		});
		await withMockSession(page, request);
		await expect(
			page
				.getByText("Auditing billing webhook idempotency & PR #1402 edge cases")
				.first(),
		).toBeVisible();
		await page.unroute("**/api/v1/recent*");
		const titleLoc = () =>
			phone
				? page.locator(".p-nav-title h1").last()
				: page.locator(".session-header h1");
		await page.evaluate(
			(id) => (location.hash = `#/a/${encodeURIComponent(id)}`),
			codexId,
		);
		await page
			.getByRole("button", { name: /Forked from apparish-auth/ })
			.click();
		await expect(titleLoc()).toHaveText("apparish-auth");
		await page.evaluate(
			(id) => (location.hash = `#/a/${encodeURIComponent(id)}`),
			codexId,
		);

		const scripts = await openCtrl(
			page,
			phone,
			"Scripts",
			"control-scripts-sheet",
			/Scripts · codex@apparish/,
		);
		await scripts.getByRole("button", { name: "Run" }).first().click();
		await expect(scripts.getByText("Exit 0")).toBeVisible();
		await scripts.getByRole("button", { name: "Close" }).click();

		const cp = await openCtrl(
			page,
			phone,
			"Checkpoints",
			"control-checkpoints-sheet",
			/Checkpoints · codex@apparish/,
			"Checkpoints & rewind",
		);
		await cp.getByLabel("Checkpoint label").fill("Snapshot");
		await cp.getByRole("button", { name: "Create checkpoint" }).click();
		await expect(cp.getByText("Snapshot", { exact: true })).toBeVisible();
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
		const forkName = phone ? "codex-mobile-cp-fork" : "codex-cp-fork";
		await forkCp.getByLabel("Agent name").fill(forkName);
		await forkCp.getByRole("button", { name: /Fork agent/ }).click();
		await expect(titleLoc()).toHaveText(forkName);
		if (phone) {
			await page.evaluate(() => (location.hash = "#/"));
			// A tap while Home slides back in is dropped, so tap until it opens.
			const archived = page.getByRole("button", { name: /Archived \(/ });
			await expect(async () => {
				if ((await archived.getAttribute("aria-expanded")) !== "true")
					await archived.click();
				await expect(archived).toHaveAttribute("aria-expanded", "true", {
					timeout: 1000,
				});
			}).toPass();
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
		await page.evaluate(
			(id) => (location.hash = `#/a/${encodeURIComponent(id)}`),
			authId,
		);
		await expect(
			page
				.getByRole("article", { name: /pulsar\.manage_agent/ })
				.getByText("agent:codex@apparish"),
		).toBeVisible();
		await page.getByRole("button", { name: /^Changes/ }).click();
		const strip = page
			.getByRole("complementary", { name: "Changes" })
			.locator(".cv-obs");
		// The strip shows the commit of the checkpoint, not its id.
		await expect(strip.getByText("Latest checkpoint")).toBeVisible();
		await expect(strip).not.toContainText("cp_auth_1");
		await strip.locator("a.cv-obs-jump").first().click();
		await expect(page).toHaveURL(/\?e=/);

		await page.getByRole("button", { name: "Settings", exact: true }).click();
		const dialog = page.getByRole("dialog", { name: "Settings" });
		await dialog
			.getByRole("button", { name: "Agent control", exact: true })
			.click();
		await expect(
			dialog.getByRole("radio", { name: /Allow their own agents/ }),
		).toBeChecked();
		await dialog.getByRole("radio", { name: /Ask me first/ }).check();
		await dialog.getByRole("button", { name: "Save policy" }).click();
		await expect(page.getByText("Agent control policy updated")).toBeVisible();
		await dialog.getByRole("button", { name: "New profile" }).click();
		await dialog.getByLabel("Profile name").fill("Nightly Verifier");
		await dialog.getByRole("button", { name: "Save profile" }).click();
		await expect(dialog.getByText("Nightly Verifier")).toBeVisible();
	});

	test("Fork without a new worktree sends no branch", async ({
		page,
		request,
	}) => {
		const id = await agentId(request, "name=codex@apparish machine=studio");
		await withMockSession(page, request);
		await page.evaluate(
			(id) => (location.hash = `#/a/${encodeURIComponent(id)}`),
			id,
		);
		await expect(
			isPhone()
				? page.locator(".p-nav-title h1").last()
				: page.locator(".session-header h1"),
		).toHaveText("codex@apparish");
		const fork = await openCtrl(
			page,
			isPhone(),
			"Fork",
			"control-fork-sheet",
			/Fork · codex@apparish/,
		);
		await fork.getByLabel("Branch (optional)").fill("feat/typed");
		await fork.getByRole("switch", { name: /Create new worktree/ }).click();
		await page.route(/\/agents\/[^/]+\/fork$/, (r) => r.fulfill({ json: {} }));
		const sent = page.waitForRequest(/\/agents\/[^/]+\/fork$/);
		await fork.getByRole("button", { name: /Fork agent/ }).click();
		const body = (await sent).postDataJSON();
		expect(body).toMatchObject({ worktree: false });
		// The server takes the branch of the agent when `base` is absent, and
		// refuses any branch without a new worktree.
		expect(body.base).toBe("");
		expect(body.branch).toBeUndefined();
	});

	test("a slow profile save does not move a user who left the page", async ({
		page,
		request,
	}) => {
		test.skip(!isPhone(), "the desktop form does not go back");
		await withMockSession(page, request);
		await page.evaluate(() => (location.hash = "#/settings"));
		await page.getByRole("button", { name: "Agent control" }).click();
		await page.getByRole("button", { name: "New profile" }).click();
		await topPage(page).getByLabel("Profile name").fill("Slow one");
		let release = () => {};
		const held = new Promise<void>((resolve) => {
			release = resolve;
		});
		await page.route("**/api/v1/profiles", async (r) => {
			if (r.request().method() === "POST") await held;
			await r.fallback();
		});
		const sent = page.waitForRequest(
			(r) => r.method() === "POST" && r.url().endsWith("/profiles"),
		);
		await topPage(page).getByRole("button", { name: "Save profile" }).click();
		await sent;
		await page.goBack();
		await expect(page).toHaveURL(/#\/settings\/control$/);
		release();
		await expectToast(page, /Saved profile/);
		await page.waitForTimeout(500);
		await expect(page).toHaveURL(/#\/settings\/control$/);
	});
});
