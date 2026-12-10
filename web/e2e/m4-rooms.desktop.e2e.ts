import type { APIRequestContext, Page } from "@playwright/test";
import { agentId, expect, ready, test } from "./fixtures.ts";
import {
	contrastFailures,
	expectPointerCursors,
	untitledIconControls,
	untitledRelativeTimes,
} from "./ui-audit.ts";

const H = { "X-Pulsar": "1" };

async function resetRooms(request: APIRequestContext) {
	const res = await request.post("/api/v1/__mock/rooms/reset", { headers: H });
	expect(res.ok()).toBe(true);
}

const main = (page: Page) =>
	page.getByRole("main", { name: "Rooms and Swarm Boards" });

test.describe("M4 Rooms & Swarm Boards (desktop)", () => {
	test.beforeEach(async ({ request }) => {
		await resetRooms(request);
	});

	test("renders seeded swarm board with goal, roster, pinned briefs, and UI invariants at 1440×900 and 1280×800", async ({
		page,
	}) => {
		await page.setViewportSize({ width: 1440, height: 900 });
		await ready(page);
		await page
			.locator(".d-brand")
			.getByRole("button", { name: "Rooms" })
			.click();
		await expect(page).toHaveURL(/#\/rooms/);
		const m = main(page);
		await expect(
			m.locator('[data-room-slug="swarm-auth-migration"]'),
		).toBeVisible();
		await m.locator('[data-room-slug="swarm-auth-migration"]').click();
		await expect(page).toHaveURL(/#\/rooms\/swarm-auth-migration$/);

		await expect(m.locator(".rooms-board-head")).toContainText(
			"Auth Migration Swarm",
		);
		await expect(m.locator(".rooms-goal-banner")).toContainText(
			"Coordinate JWT refresh mutex",
		);
		await expect(m.locator(".rooms-roster")).toContainText("apparish-auth");
		await expect(m.locator(".rooms-roster")).toContainText("codex@apparish");
		await expect(m.locator(".rooms-roster")).toContainText("omp@apparish");
		await expect(m.locator(".rooms-pinned-strip")).toContainText(
			"Pinned briefs (2)",
		);
		await expect(m.locator(".rooms-thread")).toContainText(
			"Serialized token refresh behind Mutex",
		);

		expect(await untitledIconControls(page)).toEqual([]);
		expect(await untitledRelativeTimes(page)).toEqual([]);
		await expectPointerCursors(page, "rooms desktop");
		expect(await contrastFailures(page, ".rooms-page *")).toEqual([]);

		await page.setViewportSize({ width: 1280, height: 800 });
		await expect(m.locator(".rooms-composer")).toBeVisible();
	});

	test("posts message with @all mention + Pin as brief and toggles Pin/Unpin", async ({
		page,
	}) => {
		await page.setViewportSize({ width: 1440, height: 900 });
		await page.goto("/#/rooms/swarm-auth-migration");
		const m = main(page);
		await expect(m.locator(".rooms-thread")).toBeVisible();

		await m.getByRole("button", { name: "@all", exact: true }).click();
		const box = m.getByRole("textbox", { name: "Room message" });
		await expect(box).toHaveValue(/@all /);
		await box.fill("@all Verify token refresh lock ordering before merge.");
		await m.getByRole("checkbox", { name: "Pin as brief" }).check();
		await m.getByRole("button", { name: "Send", exact: true }).click();

		const newMsg = m
			.locator(".rooms-msg")
			.filter({ hasText: "Verify token refresh lock ordering before merge." });
		await expect(newMsg).toBeVisible();
		await expect(newMsg.locator(".rooms-mention")).toContainText("@all");
		await expect(m.locator(".rooms-pinned-strip")).toContainText(
			"Pinned briefs (3)",
		);

		// Unpin the newly posted message and verify count drops back to 2.
		await newMsg.getByRole("button", { name: "Unpin", exact: true }).click();
		await expect(m.locator(".rooms-pinned-strip")).toContainText(
			"Pinned briefs (2)",
		);

		// Re-pin it from the thread.
		await newMsg.getByRole("button", { name: "Pin", exact: true }).click();
		await expect(m.locator(".rooms-pinned-strip")).toContainText(
			"Pinned briefs (3)",
		);
	});

	test("launches a Committee debate and an Advisor room via modals", async ({
		page,
	}) => {
		await page.setViewportSize({ width: 1440, height: 900 });
		await page.goto("/#/rooms");
		const m = main(page);
		await expect(m.locator(".rooms-list")).toBeVisible();

		await m.getByRole("button", { name: "Committee", exact: true }).click();
		const committeeDlg = page.getByRole("dialog", {
			name: "Start Committee Debate",
		});
		await expect(committeeDlg).toBeVisible();
		await committeeDlg
			.getByRole("textbox", { name: "Debate topic" })
			.fill("Should room replay use sequence cursors or timestamps?");
		await committeeDlg
			.getByRole("button", { name: "Start committee", exact: true })
			.click();

		await expect(page).toHaveURL(/#\/rooms\/committee-/);
		await expect(m.locator(".rooms-board-head")).toContainText("Committee:");
		await expect(m.locator(".rooms-thread")).toContainText(
			"Should room replay use sequence cursors or timestamps?",
		);

		await m.getByRole("button", { name: "Advisor", exact: true }).click();
		const advisorDlg = page.getByRole("dialog", {
			name: "Ask Read-Only Advisor",
		});
		await expect(advisorDlg).toBeVisible();
		await advisorDlg
			.getByRole("textbox", { name: "Question" })
			.fill("Audit retry backoff bounds for half-open SSE streams.");
		await advisorDlg
			.getByRole("button", { name: "Ask advisor", exact: true })
			.click();

		await expect(page).toHaveURL(/#\/rooms\/advisor-/);
		await expect(m.locator(".rooms-board-head")).toContainText("Advisor:");
		await expect(m.locator(".rooms-thread")).toContainText(
			"Audit retry backoff bounds for half-open SSE streams.",
		);
	});

	test("launches Read-Only Advisor from AgentControlPanels", async ({
		page,
		request,
	}) => {
		await page.setViewportSize({ width: 1440, height: 900 });
		const id = await agentId(request, "name=apparish-auth");
		await page.goto(`/#/a/${encodeURIComponent(id)}`);
		await page.locator(".transcript .ev:visible").first().waitFor();

		await page.getByRole("button", { name: "Fork", exact: true }).click();
		const dlg = page.getByRole("dialog", { name: /Fork · apparish-auth/ });
		await expect(dlg).toBeVisible();
		await dlg
			.getByRole("button", { name: "Ask Read-Only Advisor", exact: true })
			.click();
		await dlg
			.getByRole("textbox", { name: "Advisor question" })
			.fill("Double-check token refresh mutex edge cases.");
		await dlg.getByRole("button", { name: "Ask advisor", exact: true }).click();

		await expect(page).toHaveURL(/#\/rooms\/advisor-/);
		await expect(main(page).locator(".rooms-thread")).toContainText(
			"agent:apparish-auth",
		);
	});
});
