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

test.describe("M1 desktop Observatory control flows", () => {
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

	test("Session Header lineage pill, Scripts runner, Fork modal, and manage_agent approval card", async ({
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

		// Verify structured pulsar.manage_agent approval card.
		const seed = await request.post("/api/v1/__mock/manage-agent-approval", {
			headers: { "X-Pulsar": "1" },
			data: { agent: "apparish-auth" },
		});
		expect(seed.ok()).toBe(true);
		const authId = await agentId(request, "name=apparish-auth machine=studio");
		await page.evaluate((id) => {
			location.hash = `#/a/${encodeURIComponent(id)}`;
		}, authId);
		const card = page.getByRole("article", { name: /pulsar\.manage_agent/ });
		await expect(card.getByText("agent:codex@apparish")).toBeVisible();
		await expect(
			card.getByText("Verify edge cases on a fresh branch"),
		).toBeVisible();
		// Restore apparish-auth's original fixture approval for later specs on this worker.
		await request.post("/api/v1/__mock/realtime", {
			headers: { "X-Pulsar": "1" },
			data: { action: "restore" },
		});
	});

	test("Tree Archived (N) section and session Archive/Unarchive round-trip", async ({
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
		await request.post("/api/v1/__mock/realtime", {
			headers: { "X-Pulsar": "1" },
			data: { action: "restore" },
		});
	});

	test("Settings manages Agent Control Policy and Agent Profiles CRUD", async ({
		page,
		request,
	}) => {
		await withMockSession(page, request);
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
