import type { Page } from "@playwright/test";
import {
	agentId,
	expect,
	localhostBase,
	proveInSheet,
	ready,
	test,
	withPasskey,
} from "./fixtures.ts";
import { auditViewport, mockPost, restoreMock, VIEWPORTS } from "./helpers.ts";
import {
	contrastFailures,
	expectPointerCursors,
	siblingAlignmentFailures,
	untitledIconControls,
	untitledRelativeTimes,
} from "./ui-audit.ts";

const roomsMain = (page: Page) =>
	page.getByRole("main", { name: "Rooms and Swarm Boards" });

test.describe("Rooms, Swarm Boards & Flight Deck (desktop)", () => {
	test.beforeEach(async ({ request }) => {
		await mockPost(request, "rooms/reset");
	});

	test.afterEach(async ({ request }) => {
		await restoreMock(request);
	});

	test("renders seeded swarm board, posts @all + pinned brief, toggles Pin/Unpin, and passes UI invariants", async ({
		page,
	}) => {
		await page.setViewportSize(VIEWPORTS.desktop);
		await ready(page);
		await page
			.locator(".d-brand")
			.getByRole("button", { name: "Rooms" })
			.click();
		await expect(page).toHaveURL(/#\/rooms/);
		const m = roomsMain(page);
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
		expect(
			await siblingAlignmentFailures(
				page,
				[".rooms-head-top", ".rooms-head-actions", ".rooms-roster"],
				{ tolerance: 2, sameHeight: true },
			),
		).toEqual([]);
		await auditViewport(page, "desktop-1440x900-rooms", {
			scheme: "light",
			contrastSelector: ".rooms-page *",
		});
		await auditViewport(page, "desktop-1440x900-rooms", {
			scheme: "dark",
			contrastSelector: ".rooms-page *",
		});
		await page.emulateMedia({ colorScheme: "light" });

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

		await newMsg.getByRole("button", { name: "Unpin", exact: true }).click();
		await expect(m.locator(".rooms-pinned-strip")).toContainText(
			"Pinned briefs (2)",
		);
		await newMsg.getByRole("button", { name: "Pin", exact: true }).click();
		await expect(m.locator(".rooms-pinned-strip")).toContainText(
			"Pinned briefs (3)",
		);

		await page.setViewportSize(VIEWPORTS.laptop);
		await expect(m.locator(".rooms-composer")).toBeVisible();
	});

	test("launches Committee debate, Read-Only Advisor modal, and Advisor from Fork panel", async ({
		page,
		request,
	}) => {
		await page.setViewportSize(VIEWPORTS.desktop);
		await page.goto("/#/rooms");
		const m = roomsMain(page);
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

		// Advisor from AgentControlPanels Fork modal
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
		await expect(m.locator(".rooms-thread")).toContainText(
			"agent:apparish-auth",
		);
	});

	test("Flight Deck manages task lanes, schedules, and durable workflows across 1440x900 and 1280x800", async ({
		page,
		request,
		context,
	}) => {
		await page.setViewportSize(VIEWPORTS.desktop);
		await page.goto(`${localhostBase()}/`);
		await withPasskey(page, request, context);
		await page.goto(`${localhostBase()}/#/flightdeck`);

		const main = page.getByRole("main", { name: "Flight Deck" });
		await expect(main.locator("h1")).toHaveText("Flight Deck");

		await expect(main.locator('[data-lane-slug="auth-rollout"]')).toBeVisible();
		await expect(main.locator('[data-task-id="t_verify"]')).toBeVisible();

		await auditViewport(page, "desktop-1440x900-lanes", { scheme: "light" });
		await auditViewport(page, "desktop-1440x900-lanes", { scheme: "dark" });
		await page.emulateMedia({ colorScheme: "light" });

		await main.getByRole("button", { name: "Add task" }).click();
		await main.getByLabel("Task title").fill("Implement passkey audit");
		await main.getByLabel(/Dependencies/).fill("t_verify");
		await main.getByLabel(/Owned files/).fill("src/auth/audit.ts");
		await main.getByRole("button", { name: "Save task" }).click();
		await proveInSheet(page);

		const auditTask = main
			.locator(".fd-task")
			.filter({ hasText: "Implement passkey audit" });
		await expect(auditTask).toBeVisible();
		await expect(auditTask).toContainText("dep:t_verify");
		await expect(auditTask).toContainText("src/auth/audit.ts");

		const verifyCard = main.locator('[data-task-id="t_verify"]');
		await verifyCard.getByRole("button", { name: "Done" }).click();
		await expect(verifyCard).toContainText("done");
		await verifyCard.getByRole("button", { name: "Requeue" }).click();
		await expect(verifyCard).toContainText("pending");

		await main.getByRole("button", { name: "New lane" }).click();
		await main.getByLabel("Slug").fill("kernel-sync");
		await main.getByLabel("Title").fill("Kernel Sync");
		await main.getByLabel("Goal").fill("Coordinate rust subsystem lanes");
		await main.getByRole("button", { name: "Create lane" }).click();
		await expect(main.locator('[data-lane-slug="kernel-sync"]')).toBeVisible();
		await expect(main).toContainText("Coordinate rust subsystem lanes");

		expect(await untitledIconControls(page)).toEqual([]);
		expect(await contrastFailures(page, ".fd-page *")).toEqual([]);
		expect(
			await siblingAlignmentFailures(
				page,
				[".fd-head-top", ".fd-tabs", ".fd-actions"],
				{ tolerance: 1.5, sameHeight: true },
			),
		).toEqual([]);

		await page.setViewportSize(VIEWPORTS.laptop);
		await auditViewport(page, "desktop-1280x800-lanes", { scheme: "light" });
		await auditViewport(page, "desktop-1280x800-lanes", { scheme: "dark" });
		await page.emulateMedia({ colorScheme: "light" });

		// Schedules tab
		await page.setViewportSize(VIEWPORTS.desktop);
		await main.getByRole("tab", { name: /^Schedules/ }).click();
		const schedCard = main.locator('[data-schedule-id="sched_monitor"]');
		await expect(schedCard).toBeVisible();

		await schedCard.getByRole("button", { name: "Pause" }).click();
		await expect(
			schedCard.getByRole("button", { name: "Resume" }),
		).toBeVisible();
		await schedCard.getByRole("button", { name: "Resume" }).click();
		await expect(
			schedCard.getByRole("button", { name: "Pause" }),
		).toBeVisible();

		await schedCard.getByRole("button", { name: "Run now" }).click();
		await schedCard.getByRole("button", { name: "Runs" }).click();
		await expect(schedCard).toContainText("triggered lane:auth-rollout");

		await main.getByRole("button", { name: "New schedule" }).click();
		await main.getByLabel("Name").fill("Hourly release pulse");
		await main.getByLabel("Target address").fill("lane:auth-rollout");
		await main.getByLabel("Prompt").fill("Check stalled lease claims");
		await main.getByRole("button", { name: "Save schedule" }).click();
		await expect(main).toContainText("Hourly release pulse");

		await auditViewport(page, "desktop-1440x900-schedules", {
			scheme: "light",
			contrastSelector: ".fd-page *",
		});
		await auditViewport(page, "desktop-1440x900-schedules", { scheme: "dark" });
		await page.emulateMedia({ colorScheme: "light" });

		// Workflows tab
		await main.getByRole("tab", { name: /^Workflows/ }).click();
		const wfCard = main.locator('[data-workflow-name="release-check"]');
		await expect(wfCard).toBeVisible();
		await wfCard.getByRole("button", { name: "Run" }).click();

		const wfRuns = main.getByRole("region", { name: "Workflow runs" });
		await expect(wfRuns).toBeVisible();
		await expect(wfRuns).toContainText("release-check: checks green");

		await auditViewport(page, "desktop-1440x900-workflows", {
			scheme: "light",
			contrastSelector: ".fd-page *",
		});
		await auditViewport(page, "desktop-1440x900-workflows", { scheme: "dark" });
		await page.emulateMedia({ colorScheme: "light" });
	});
});
