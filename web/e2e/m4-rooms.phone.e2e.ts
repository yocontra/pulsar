import type { APIRequestContext, Page } from "@playwright/test";
import { expect, test } from "./fixtures.ts";
import { contrastFailures } from "./ui-audit.ts";

const H = { "X-Pulsar": "1" };

async function resetRooms(request: APIRequestContext) {
	const res = await request.post("/api/v1/__mock/rooms/reset", { headers: H });
	expect(res.ok()).toBe(true);
}

const top = (page: Page) =>
	page.locator("ion-nav > .ion-page:not(.ion-page-hidden)").last();

test.describe("M4 Rooms & Swarm Boards (phone)", () => {
	test.beforeEach(async ({ request }) => {
		await resetRooms(request);
	});

	test("opens Rooms from Home, views swarm board, posts @all + pinned brief, toggles Unpin at 375px", async ({
		page,
	}) => {
		await page.setViewportSize({ width: 375, height: 812 });
		await page.goto("/");
		const roomsBtn = top(page).getByRole("button", { name: "Rooms" });
		await expect(roomsBtn).toBeVisible();
		await roomsBtn.click();

		await expect(page).toHaveURL(/#\/rooms$/);
		const listPage = top(page);
		await expect(
			listPage.locator('[data-room-slug="swarm-auth-migration"]'),
		).toBeVisible();
		await listPage.locator('[data-room-slug="swarm-auth-migration"]').click();

		await expect(page).toHaveURL(/#\/rooms\/swarm-auth-migration$/);
		const detail = top(page);
		await expect(detail.locator(".rooms-goal-banner")).toContainText(
			"Coordinate JWT refresh mutex",
		);
		await expect(detail.locator(".rooms-roster")).toContainText(
			"apparish-auth",
		);
		await expect(detail.locator(".rooms-pinned-strip")).toContainText(
			"Pinned briefs (2)",
		);

		const overflow = await page.evaluate(
			() => document.documentElement.scrollWidth,
		);
		expect(overflow).toBeLessThanOrEqual(375);

		await detail.getByRole("button", { name: "@all", exact: true }).click();
		await detail
			.getByRole("textbox", { name: "Room message" })
			.fill("@all Confirm mobile swarm sync.");
		await detail.getByRole("checkbox", { name: "Pin as brief" }).check();
		await detail.getByRole("button", { name: "Send", exact: true }).click();

		const posted = detail
			.locator(".rooms-msg")
			.filter({ hasText: "Confirm mobile swarm sync." });
		await expect(posted).toBeVisible();
		await expect(detail.locator(".rooms-pinned-strip")).toContainText(
			"Pinned briefs (3)",
		);
		await posted.getByRole("button", { name: "Unpin", exact: true }).click();
		await expect(detail.locator(".rooms-pinned-strip")).toContainText(
			"Pinned briefs (2)",
		);

		expect(await contrastFailures(page, ".rooms-workspace *")).toEqual([]);
	});

	test("launches Committee and Advisor from mobile sheets", async ({
		page,
	}) => {
		await page.setViewportSize({ width: 375, height: 812 });
		await page.goto("/#/rooms");
		const listPage = top(page);
		await expect(listPage.locator(".rooms-list")).toBeVisible();

		await listPage
			.getByRole("button", { name: "Committee", exact: true })
			.click();
		const cSheet = page.getByTestId("rooms-committee-sheet");
		await expect(cSheet).toBeVisible();
		await cSheet
			.getByRole("textbox", { name: "Debate topic" })
			.fill("Compare mobile drawer vs page navigation for boards.");
		await cSheet
			.getByRole("button", { name: "Start committee", exact: true })
			.click();

		await expect(page).toHaveURL(/#\/rooms\/committee-/);
		await expect(top(page).locator(".rooms-thread")).toContainText(
			"Compare mobile drawer vs page navigation for boards.",
		);

		await page.goto("/#/rooms");
		await top(page)
			.getByRole("button", { name: "Advisor", exact: true })
			.click();
		const aSheet = page.getByTestId("rooms-advisor-sheet");
		await expect(aSheet).toBeVisible();
		await aSheet
			.getByRole("textbox", { name: "Question" })
			.fill("Review mobile composer keyboard overlap.");
		await aSheet
			.getByRole("button", { name: "Ask advisor", exact: true })
			.click();

		await expect(page).toHaveURL(/#\/rooms\/advisor-/);
		await expect(top(page).locator(".rooms-thread")).toContainText(
			"Review mobile composer keyboard overlap.",
		);
	});
});
