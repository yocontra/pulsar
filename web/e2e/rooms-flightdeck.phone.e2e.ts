import {
	expect,
	localhostBase,
	proveInSheet,
	resetPasskeys,
	test,
} from "./fixtures.ts";
import {
	auditViewport,
	mockPost,
	restoreMock,
	topPage,
	VIEWPORTS,
} from "./helpers.ts";
import { softAuthenticator } from "./soft-webauthn.ts";
import { contrastFailures, siblingAlignmentFailures } from "./ui-audit.ts";

test.describe("Rooms & Flight Deck (phone, Duo & iPad)", () => {
	test.beforeEach(async ({ request }) => {
		await mockPost(request, "rooms/reset");
	});

	test.afterEach(async ({ request }) => {
		await restoreMock(request);
	});

	test("opens Rooms, views swarm board, posts @all + pinned brief, toggles Unpin, and runs Committee/Advisor sheets", async ({
		page,
	}) => {
		await page.setViewportSize(VIEWPORTS.mini);
		await page.goto("/");
		const roomsBtn = topPage(page).getByRole("button", { name: "Rooms" });
		await expect(roomsBtn).toBeVisible();
		await roomsBtn.click();

		await expect(page).toHaveURL(/#\/rooms$/);
		const listPage = topPage(page);
		await expect(
			listPage.locator('[data-room-slug="swarm-auth-migration"]'),
		).toBeVisible();
		await listPage.locator('[data-room-slug="swarm-auth-migration"]').click();

		await expect(page).toHaveURL(/#\/rooms\/swarm-auth-migration$/);
		const detail = topPage(page);
		await expect(detail.locator(".rooms-goal-banner")).toContainText(
			"Coordinate JWT refresh mutex",
		);
		await expect(detail.locator(".rooms-roster")).toContainText(
			"apparish-auth",
		);
		await expect(detail.locator(".rooms-pinned-strip")).toContainText(
			"Pinned briefs (2)",
		);
		await expect(detail.locator(".rooms-thread")).toBeVisible();

		const overflow = await page.evaluate(
			() => document.documentElement.scrollWidth,
		);
		expect(overflow).toBeLessThanOrEqual(VIEWPORTS.mini.width);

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

		// Committee & Advisor mobile sheets
		await page.goto("/#/rooms");
		await expect(topPage(page).locator(".rooms-list")).toBeVisible();

		await topPage(page)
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
		await expect(topPage(page).locator(".rooms-thread")).toContainText(
			"Compare mobile drawer vs page navigation for boards.",
		);

		await page.goto("/#/rooms");
		await topPage(page)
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
		await expect(topPage(page).locator(".rooms-thread")).toContainText(
			"Review mobile composer keyboard overlap.",
		);
	});

	test("operates Flight Deck Lanes, Schedules, and Workflows on Duo unfolded (626x890)", async ({
		page,
		request,
		browserName,
		errors,
	}) => {
		test.skip(
			process.platform === "linux" && browserName === "webkit",
			"no WebAuthn in Linux WebKit",
		);
		await page.setViewportSize(VIEWPORTS.duoInner);
		await resetPasskeys(request);
		await softAuthenticator(page);

		await page.goto(`${localhostBase()}/#/flightdeck`);
		const view = topPage(page).getByTestId("flightdeck-phone");
		await expect(view.locator('[data-lane-slug="auth-rollout"]')).toBeVisible();

		await auditViewport(page, "duo-626x890-lanes", {
			width: VIEWPORTS.duoInner.width,
			scheme: "light",
			errors,
		});
		await auditViewport(page, "duo-626x890-lanes", {
			width: VIEWPORTS.duoInner.width,
			scheme: "dark",
			errors,
		});
		await page.emulateMedia({ colorScheme: "light" });

		await view.getByRole("button", { name: "Add task" }).click();
		await view.getByLabel("Task title").fill("Validate Duo layout");
		await view.getByRole("button", { name: "Save task" }).click();
		await proveInSheet(page);
		await expect(view.getByText("Validate Duo layout")).toBeVisible();

		const verifyCard = view.locator('[data-task-id="t_verify"]');
		await verifyCard.getByRole("button", { name: "Done" }).click();
		await expect(verifyCard).toContainText("done");
		expect(await contrastFailures(page, ".fd-phone-body *")).toEqual([]);
		expect(
			await siblingAlignmentFailures(
				page,
				[".fd-tabs", ".fd-actions", ".fd-pills"],
				{ tolerance: 1.5, sameHeight: true },
			),
		).toEqual([]);

		// Schedules tab
		await view.getByRole("tab", { name: /^Schedules/ }).click();
		const schedCard = view.locator('[data-schedule-id="sched_monitor"]');
		await expect(schedCard).toBeVisible();
		await schedCard.getByRole("button", { name: "Pause" }).click();
		await expect(
			schedCard.getByRole("button", { name: "Resume" }),
		).toBeVisible();
		await schedCard.getByRole("button", { name: "Resume" }).click();
		await schedCard.getByRole("button", { name: "Run now" }).click();
		await schedCard.getByRole("button", { name: "Runs" }).click();
		await expect(schedCard).toContainText("triggered lane:auth-rollout");

		await auditViewport(page, "duo-626x890-schedules", {
			width: VIEWPORTS.duoInner.width,
			scheme: "light",
			errors,
		});
		await auditViewport(page, "duo-626x890-schedules", {
			width: VIEWPORTS.duoInner.width,
			scheme: "dark",
			errors,
		});
		await page.emulateMedia({ colorScheme: "light" });

		// Workflows tab
		await view.getByRole("tab", { name: /^Workflows/ }).click();
		const wfCard = view.locator('[data-workflow-name="release-check"]');
		await expect(wfCard).toBeVisible();
		await wfCard.getByRole("button", { name: "Run" }).click();
		await expect(
			view.getByRole("region", { name: "Workflow runs" }),
		).toContainText("release-check: checks green");

		await auditViewport(page, "duo-626x890-workflows", {
			width: VIEWPORTS.duoInner.width,
			scheme: "light",
			errors,
		});
		await auditViewport(page, "duo-626x890-workflows", {
			width: VIEWPORTS.duoInner.width,
			scheme: "dark",
			errors,
		});
	});

	test("renders Flight Deck cleanly without overflow or contrast issues on Duo cover (466), mini (375), and iPad (820)", async ({
		page,
		request,
		browserName,
		errors,
	}) => {
		test.skip(
			process.platform === "linux" && browserName === "webkit",
			"no WebAuthn in Linux WebKit",
		);
		await resetPasskeys(request);
		await softAuthenticator(page);

		// 1. Duo cover (466x678)
		await page.setViewportSize(VIEWPORTS.duoCover);
		await page.goto(`${localhostBase()}/#/flightdeck`);
		const view = topPage(page).getByTestId("flightdeck-phone");
		await expect(view.locator('[data-lane-slug="auth-rollout"]')).toBeVisible();
		await auditViewport(page, "duo-466x678-lanes", {
			width: VIEWPORTS.duoCover.width,
			scheme: "light",
			errors,
		});
		await auditViewport(page, "duo-466x678-lanes", {
			width: VIEWPORTS.duoCover.width,
			scheme: "dark",
			errors,
		});
		await page.emulateMedia({ colorScheme: "light" });
		expect(await contrastFailures(page, ".fd-phone-body *")).toEqual([]);

		// 2. iPhone 13 mini (375x812)
		await page.setViewportSize(VIEWPORTS.mini);
		await view.getByRole("tab", { name: /^Lanes/ }).click();
		await expect(view.locator('[data-task-id="t_verify"]')).toBeVisible();
		await auditViewport(page, "mini-375x812-lanes", {
			width: VIEWPORTS.mini.width,
			scheme: "light",
			errors,
		});
		await auditViewport(page, "mini-375x812-lanes", {
			width: VIEWPORTS.mini.width,
			scheme: "dark",
			errors,
		});
		await view.getByRole("tab", { name: /^Schedules/ }).click();
		await auditViewport(page, "mini-375x812-schedules", {
			width: VIEWPORTS.mini.width,
			scheme: "light",
			errors,
		});
		await auditViewport(page, "mini-375x812-schedules", {
			width: VIEWPORTS.mini.width,
			scheme: "dark",
			errors,
		});
		await page.emulateMedia({ colorScheme: "light" });
		expect(await contrastFailures(page, ".fd-phone-body *")).toEqual([]);

		// 3. iPad (820x1180)
		await page.setViewportSize(VIEWPORTS.ipad);
		await view.getByRole("tab", { name: /^Lanes/ }).click();
		await expect(view.locator('[data-lane-slug="auth-rollout"]')).toBeVisible();
		await auditViewport(page, "ipad-820x1180-lanes", {
			width: VIEWPORTS.ipad.width,
			scheme: "light",
			errors,
		});
		await auditViewport(page, "ipad-820x1180-lanes", {
			width: VIEWPORTS.ipad.width,
			scheme: "dark",
			errors,
		});
		await page.emulateMedia({ colorScheme: "light" });
		expect(await contrastFailures(page, ".fd-phone-body *")).toEqual([]);
	});
});
