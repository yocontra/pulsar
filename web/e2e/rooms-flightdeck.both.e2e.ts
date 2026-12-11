import {
	agentId,
	expect,
	localhostBase,
	proveInSheet,
	ready,
	resetPasskeys,
	test,
} from "./fixtures.ts";
import {
	auditSchemes,
	expectNoHorizontalOverflow,
	isPhone,
	mockPost,
	restoreMock,
	setupPasskey,
	skipWithoutWebAuthn,
	topPage,
	VIEWPORTS,
} from "./helpers.ts";
import { softAuthenticator } from "./soft-webauthn.ts";
import {
	contrastFailures,
	expectPointerCursors,
	siblingAlignmentFailures,
	untitledIconControls,
	untitledRelativeTimes,
} from "./ui-audit.ts";

test.describe("Rooms, Swarm Boards & Flight Deck", () => {
	test.beforeEach(async ({ request }) => {
		await mockPost(request, "rooms/reset");
	});
	test.afterEach(async ({ request }) => {
		await restoreMock(request);
	});

	test("renders seeded swarm board, posts @all + pinned brief, toggles Pin/Unpin, and passes UI invariants", async ({
		page,
	}) => {
		const phone = isPhone();
		await page.setViewportSize(phone ? VIEWPORTS.mini : VIEWPORTS.desktop);
		await ready(page);
		if (phone)
			await topPage(page).getByRole("button", { name: "Rooms" }).click();
		else
			await page
				.locator(".d-brand")
				.getByRole("button", { name: "Rooms" })
				.click();
		await expect(page).toHaveURL(/#\/rooms/);
		const scope = phone
			? topPage(page)
			: page.getByRole("main", { name: "Rooms and Swarm Boards" });
		await scope.locator('[data-room-slug="swarm-auth-migration"]').click();
		await expect(page).toHaveURL(/#\/rooms\/swarm-auth-migration$/);
		await expect(scope.locator(".rooms-goal-banner")).toContainText(
			"Coordinate JWT refresh mutex",
		);
		await expect(scope.locator(".rooms-pinned-strip")).toContainText(
			"Pinned briefs (2)",
		);
		if (phone) {
			await expectNoHorizontalOverflow(page, VIEWPORTS.mini.width);
		} else {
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
			await auditSchemes(page, "desktop-1440x900-rooms", {
				contrastSelector: ".rooms-page *",
				darkContrast: true,
			});
		}
		await scope.getByRole("button", { name: "@all", exact: true }).click();
		const msg = phone
			? "@all Confirm mobile swarm sync."
			: "@all Verify token refresh lock ordering before merge.";
		await scope.getByRole("textbox", { name: "Room message" }).fill(msg);
		await scope.getByRole("checkbox", { name: "Pin as brief" }).check();
		await scope.getByRole("button", { name: "Send", exact: true }).click();
		const newMsg = scope
			.locator(".rooms-msg")
			.filter({ hasText: msg.slice(5) });
		await expect(newMsg).toBeVisible();
		await expect(scope.locator(".rooms-pinned-strip")).toContainText(
			"Pinned briefs (3)",
		);
		await newMsg.getByRole("button", { name: "Unpin", exact: true }).click();
		await expect(scope.locator(".rooms-pinned-strip")).toContainText(
			"Pinned briefs (2)",
		);
	});

	test("launches Committee debate and Read-Only Advisor", async ({
		page,
		request,
	}) => {
		const phone = isPhone();
		await page.setViewportSize(phone ? VIEWPORTS.mini : VIEWPORTS.desktop);
		await page.goto("/#/rooms");
		const scope = () =>
			phone
				? topPage(page)
				: page.getByRole("main", { name: "Rooms and Swarm Boards" });
		await expect(scope().locator(".rooms-list")).toBeVisible();
		await scope()
			.getByRole("button", { name: "Committee", exact: true })
			.click();
		const committeeDlg = phone
			? page.getByTestId("rooms-committee-sheet")
			: page.getByRole("dialog", { name: "Start Committee Debate" });
		const topic = "Should room replay use sequence cursors or timestamps?";
		await committeeDlg
			.getByRole("textbox", { name: "Debate topic" })
			.fill(topic);
		await committeeDlg
			.getByRole("button", { name: "Start committee", exact: true })
			.click();
		await expect(page).toHaveURL(/#\/rooms\/committee-/);
		await expect(scope().locator(".rooms-thread")).toContainText(topic);

		if (phone) await page.goto("/#/rooms");
		await scope().getByRole("button", { name: "Advisor", exact: true }).click();
		const advisorDlg = phone
			? page.getByTestId("rooms-advisor-sheet")
			: page.getByRole("dialog", { name: "Ask Read-Only Advisor" });
		const q = "Audit retry backoff bounds for half-open SSE streams.";
		await advisorDlg.getByRole("textbox", { name: "Question" }).fill(q);
		await advisorDlg
			.getByRole("button", { name: "Ask advisor", exact: true })
			.click();
		await expect(page).toHaveURL(/#\/rooms\/advisor-/);
		await expect(scope().locator(".rooms-thread")).toContainText(q);

		if (!phone) {
			const id = await agentId(request, "name=apparish-auth");
			await page.goto(`/#/a/${encodeURIComponent(id)}`);
			await page.locator(".transcript .ev:visible").first().waitFor();
			await page.getByRole("button", { name: "Fork", exact: true }).click();
			const dlg = page.getByRole("dialog", { name: /Fork · apparish-auth/ });
			await dlg
				.getByRole("button", { name: "Ask Read-Only Advisor", exact: true })
				.click();
			await dlg
				.getByRole("textbox", { name: "Advisor question" })
				.fill("Double-check token refresh mutex edge cases.");
			await dlg
				.getByRole("button", { name: "Ask advisor", exact: true })
				.click();
			await expect(page).toHaveURL(/#\/rooms\/advisor-/);
			await expect(scope().locator(".rooms-thread")).toContainText(
				"agent:apparish-auth",
			);
		}
	});

	test("Flight Deck manages task lanes, schedules, and durable workflows", async ({
		page,
		request,
		context,
		browserName,
		errors,
	}) => {
		const phone = isPhone();
		if (phone) skipWithoutWebAuthn(browserName);
		const vp = phone ? VIEWPORTS.duoInner : VIEWPORTS.desktop;
		const auditOpts = phone ? { width: vp.width, errors } : {};
		await page.setViewportSize(vp);
		if (phone) {
			await resetPasskeys(request);
			await softAuthenticator(page);
		} else {
			await setupPasskey(page, request, context);
		}
		await page.goto(`${localhostBase()}/#/flightdeck`);
		const view = phone
			? topPage(page).getByTestId("flightdeck-phone")
			: page.getByRole("main", { name: "Flight Deck" });
		await expect(view.locator('[data-lane-slug="auth-rollout"]')).toBeVisible();
		await auditSchemes(
			page,
			`${phone ? "duo-626x890" : "desktop-1440x900"}-lanes`,
			auditOpts,
		);

		await view.getByRole("button", { name: "Add task" }).click();
		const taskTitle = phone ? "Validate Duo layout" : "Implement passkey audit";
		await view.getByLabel("Task title").fill(taskTitle);
		if (!phone) {
			await view.getByLabel(/Dependencies/).fill("t_verify");
			await view.getByLabel(/Owned files/).fill("src/auth/audit.ts");
		}
		await view.getByRole("button", { name: "Save task" }).click();
		await proveInSheet(page);
		await expect(
			view.locator(".fd-task").filter({ hasText: taskTitle }),
		).toBeVisible();

		const verifyCard = view.locator('[data-task-id="t_verify"]');
		await verifyCard.getByRole("button", { name: "Done" }).click();
		await expect(verifyCard).toContainText("done");
		if (!phone) {
			await verifyCard.getByRole("button", { name: "Requeue" }).click();
			await expect(verifyCard).toContainText("pending");
			await view.getByRole("button", { name: "New lane" }).click();
			await view.getByLabel("Slug").fill("kernel-sync");
			await view.getByLabel("Title").fill("Kernel Sync");
			await view.getByLabel("Goal").fill("Coordinate rust subsystem lanes");
			await view.getByRole("button", { name: "Create lane" }).click();
			await expect(
				view.locator('[data-lane-slug="kernel-sync"]'),
			).toBeVisible();
			expect(await contrastFailures(page, ".fd-page *")).toEqual([]);
		} else {
			expect(await contrastFailures(page, ".fd-phone-body *")).toEqual([]);
		}

		await view.getByRole("tab", { name: /^Schedules/ }).click();
		const schedCard = view.locator('[data-schedule-id="sched_monitor"]');
		await schedCard.getByRole("button", { name: "Pause" }).click();
		await schedCard.getByRole("button", { name: "Resume" }).click();
		await schedCard.getByRole("button", { name: "Run now" }).click();
		await schedCard.getByRole("button", { name: "Runs" }).click();
		await expect(schedCard).toContainText("triggered lane:auth-rollout");
		if (!phone) {
			await view.getByRole("button", { name: "New schedule" }).click();
			await view.getByLabel("Name").fill("Hourly release pulse");
			await view.getByLabel("Target address").fill("lane:auth-rollout");
			await view.getByLabel("Prompt").fill("Check stalled lease claims");
			await view.getByRole("button", { name: "Save schedule" }).click();
			await expect(view).toContainText("Hourly release pulse");
		}

		await view.getByRole("tab", { name: /^Workflows/ }).click();
		await view
			.locator('[data-workflow-name="release-check"]')
			.getByRole("button", { name: "Run" })
			.click();
		await expect(
			view.getByRole("region", { name: "Workflow runs" }),
		).toContainText("release-check: checks green");
	});
});
