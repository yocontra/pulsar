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
		const vp = phone ? VIEWPORTS.mini : VIEWPORTS.desktop;
		await page.setViewportSize(vp);
		await ready(page);
		if (phone) {
			await topPage(page).getByRole("button", { name: "Rooms" }).click();
		} else {
			await page
				.locator(".d-brand")
				.getByRole("button", { name: "Rooms" })
				.click();
		}
		await expect(page).toHaveURL(/#\/rooms/);
		const listScope = phone
			? topPage(page)
			: page.getByRole("main", { name: "Rooms and Swarm Boards" });
		await expect(
			listScope.locator('[data-room-slug="swarm-auth-migration"]'),
		).toBeVisible();
		await listScope.locator('[data-room-slug="swarm-auth-migration"]').click();
		await expect(page).toHaveURL(/#\/rooms\/swarm-auth-migration$/);

		const m = phone
			? topPage(page)
			: page.getByRole("main", { name: "Rooms and Swarm Boards" });
		await expect(m.locator(".rooms-goal-banner")).toContainText(
			"Coordinate JWT refresh mutex",
		);
		await expect(m.locator(".rooms-roster")).toContainText("apparish-auth");
		await expect(m.locator(".rooms-pinned-strip")).toContainText(
			"Pinned briefs (2)",
		);
		await expect(m.locator(".rooms-thread")).toBeVisible();

		if (phone) {
			await expectNoHorizontalOverflow(page, VIEWPORTS.mini.width);
		} else {
			await expect(m.locator(".rooms-board-head")).toContainText(
				"Auth Migration Swarm",
			);
			await expect(m.locator(".rooms-roster")).toContainText("codex@apparish");
			await expect(m.locator(".rooms-roster")).toContainText("omp@apparish");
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
			await auditSchemes(page, "desktop-1440x900-rooms", {
				contrastSelector: ".rooms-page *",
				darkContrast: true,
			});
		}

		await m.getByRole("button", { name: "@all", exact: true }).click();
		const box = m.getByRole("textbox", { name: "Room message" });
		if (!phone) await expect(box).toHaveValue(/@all /);
		const msg = phone
			? "@all Confirm mobile swarm sync."
			: "@all Verify token refresh lock ordering before merge.";
		await box.fill(msg);
		await m.getByRole("checkbox", { name: "Pin as brief" }).check();
		await m.getByRole("button", { name: "Send", exact: true }).click();

		const newMsg = m.locator(".rooms-msg").filter({ hasText: msg.slice(5) });
		await expect(newMsg).toBeVisible();
		if (!phone)
			await expect(newMsg.locator(".rooms-mention")).toContainText("@all");
		await expect(m.locator(".rooms-pinned-strip")).toContainText(
			"Pinned briefs (3)",
		);

		await newMsg.getByRole("button", { name: "Unpin", exact: true }).click();
		await expect(m.locator(".rooms-pinned-strip")).toContainText(
			"Pinned briefs (2)",
		);
		if (!phone) {
			await newMsg.getByRole("button", { name: "Pin", exact: true }).click();
			await expect(m.locator(".rooms-pinned-strip")).toContainText(
				"Pinned briefs (3)",
			);
			await page.setViewportSize(VIEWPORTS.laptop);
			await expect(m.locator(".rooms-composer")).toBeVisible();
		} else {
			expect(await contrastFailures(page, ".rooms-workspace *")).toEqual([]);
		}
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
		if (!phone)
			await expect(scope().locator(".rooms-board-head")).toBeVisible();

		await scope()
			.getByRole("button", { name: "Committee", exact: true })
			.click();
		const committeeDlg = phone
			? page.getByTestId("rooms-committee-sheet")
			: page.getByRole("dialog", { name: "Start Committee Debate" });
		await expect(committeeDlg).toBeVisible();
		const topic = phone
			? "Compare mobile drawer vs page navigation for boards."
			: "Should room replay use sequence cursors or timestamps?";
		await committeeDlg
			.getByRole("textbox", { name: "Debate topic" })
			.fill(topic);
		await committeeDlg
			.getByRole("button", { name: "Start committee", exact: true })
			.click();
		await expect(page).toHaveURL(/#\/rooms\/committee-/);
		if (!phone)
			await expect(scope().locator(".rooms-board-head")).toContainText(
				"Committee:",
			);
		await expect(scope().locator(".rooms-thread")).toContainText(topic);

		if (phone) {
			await page.goto("/#/rooms");
			await expect(scope().locator(".rooms-list")).toBeVisible();
		}
		await scope().getByRole("button", { name: "Advisor", exact: true }).click();
		const advisorDlg = phone
			? page.getByTestId("rooms-advisor-sheet")
			: page.getByRole("dialog", { name: "Ask Read-Only Advisor" });
		await expect(advisorDlg).toBeVisible();
		const question = phone
			? "Review mobile composer keyboard overlap."
			: "Audit retry backoff bounds for half-open SSE streams.";
		await advisorDlg.getByRole("textbox", { name: "Question" }).fill(question);
		await advisorDlg
			.getByRole("button", { name: "Ask advisor", exact: true })
			.click();
		await expect(page).toHaveURL(/#\/rooms\/advisor-/);
		if (!phone)
			await expect(scope().locator(".rooms-board-head")).toContainText(
				"Advisor:",
			);
		await expect(scope().locator(".rooms-thread")).toContainText(question);

		if (!phone) {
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
		const tag = phone ? "duo-626x890" : "desktop-1440x900";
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
		if (!phone) await expect(view.locator("h1")).toHaveText("Flight Deck");
		await expect(view.locator('[data-lane-slug="auth-rollout"]')).toBeVisible();
		if (!phone)
			await expect(view.locator('[data-task-id="t_verify"]')).toBeVisible();

		await auditSchemes(page, `${tag}-lanes`, auditOpts);

		await view.getByRole("button", { name: "Add task" }).click();
		const taskTitle = phone ? "Validate Duo layout" : "Implement passkey audit";
		await view.getByLabel("Task title").fill(taskTitle);
		if (!phone) {
			await view.getByLabel(/Dependencies/).fill("t_verify");
			await view.getByLabel(/Owned files/).fill("src/auth/audit.ts");
		}
		await view.getByRole("button", { name: "Save task" }).click();
		await proveInSheet(page);

		const createdTask = view.locator(".fd-task").filter({ hasText: taskTitle });
		await expect(createdTask).toBeVisible();
		if (!phone) {
			await expect(createdTask).toContainText("dep:t_verify");
			await expect(createdTask).toContainText("src/auth/audit.ts");
		}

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
			await expect(view).toContainText("Coordinate rust subsystem lanes");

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
			await auditSchemes(page, "desktop-1280x800-lanes");
			await page.setViewportSize(VIEWPORTS.desktop);
		} else {
			expect(await contrastFailures(page, ".fd-phone-body *")).toEqual([]);
			expect(
				await siblingAlignmentFailures(
					page,
					[".fd-tabs", ".fd-actions", ".fd-pills"],
					{ tolerance: 1.5, sameHeight: true },
				),
			).toEqual([]);
		}

		// Schedules tab
		await view.getByRole("tab", { name: /^Schedules/ }).click();
		const schedCard = view.locator('[data-schedule-id="sched_monitor"]');
		await expect(schedCard).toBeVisible();
		await schedCard.getByRole("button", { name: "Pause" }).click();
		await expect(
			schedCard.getByRole("button", { name: "Resume" }),
		).toBeVisible();
		await schedCard.getByRole("button", { name: "Resume" }).click();
		if (!phone)
			await expect(
				schedCard.getByRole("button", { name: "Pause" }),
			).toBeVisible();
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
		await auditSchemes(page, `${tag}-schedules`, {
			...auditOpts,
			...(phone ? {} : { contrastSelector: ".fd-page *" }),
		});

		// Workflows tab
		await view.getByRole("tab", { name: /^Workflows/ }).click();
		const wfCard = view.locator('[data-workflow-name="release-check"]');
		await expect(wfCard).toBeVisible();
		await wfCard.getByRole("button", { name: "Run" }).click();
		const wfRuns = view.getByRole("region", { name: "Workflow runs" });
		await expect(wfRuns).toBeVisible();
		await expect(wfRuns).toContainText("release-check: checks green");

		await auditSchemes(page, `${tag}-workflows`, {
			...auditOpts,
			...(phone ? {} : { contrastSelector: ".fd-page *" }),
		});
	});

	test("renders Flight Deck cleanly without overflow or contrast issues on Duo cover (466), mini (375), and iPad (820)", async ({
		page,
		request,
		browserName,
		errors,
	}) => {
		test.skip(!isPhone(), "phone only");
		skipWithoutWebAuthn(browserName);
		await resetPasskeys(request);
		await softAuthenticator(page);

		await page.setViewportSize(VIEWPORTS.duoCover);
		await page.goto(`${localhostBase()}/#/flightdeck`);
		const view = topPage(page).getByTestId("flightdeck-phone");
		await expect(view.locator('[data-lane-slug="auth-rollout"]')).toBeVisible();
		await auditSchemes(page, "duo-466x678-lanes", {
			width: VIEWPORTS.duoCover.width,
			errors,
		});
		expect(await contrastFailures(page, ".fd-phone-body *")).toEqual([]);

		await page.setViewportSize(VIEWPORTS.mini);
		await view.getByRole("tab", { name: /^Lanes/ }).click();
		await expect(view.locator('[data-task-id="t_verify"]')).toBeVisible();
		await auditSchemes(page, "mini-375x812-lanes", {
			width: VIEWPORTS.mini.width,
			errors,
		});
		await view.getByRole("tab", { name: /^Schedules/ }).click();
		await auditSchemes(page, "mini-375x812-schedules", {
			width: VIEWPORTS.mini.width,
			errors,
		});
		expect(await contrastFailures(page, ".fd-phone-body *")).toEqual([]);

		await page.setViewportSize(VIEWPORTS.ipad);
		await view.getByRole("tab", { name: /^Lanes/ }).click();
		await expect(view.locator('[data-lane-slug="auth-rollout"]')).toBeVisible();
		await auditSchemes(page, "ipad-820x1180-lanes", {
			width: VIEWPORTS.ipad.width,
			errors,
		});
		expect(await contrastFailures(page, ".fd-phone-body *")).toEqual([]);
	});
});
