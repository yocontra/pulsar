import {
	agentId,
	expect,
	localhostBase,
	proveInSheet,
	ready,
	test,
} from "./fixtures.ts";
import {
	expectNoHorizontalOverflow,
	isPhone,
	mockPost,
	restoreMock,
	setupPlatformPasskey,
	skipWithoutWebAuthn,
	topPage,
	VIEWPORTS,
} from "./helpers.ts";
import { contrastFailures } from "./ui-audit.ts";

test.describe("Rooms, Swarm Boards & Flight Deck", () => {
	test.beforeEach(({ request }) => mockPost(request, "rooms/reset"));
	test.afterEach(({ request }) => restoreMock(request));

	test("swarm board, @all + pin toggle, committee, and read-only advisor", async ({
		page,
		request,
	}) => {
		const phone = isPhone();
		await page.setViewportSize(phone ? VIEWPORTS.mini : VIEWPORTS.desktop);
		await ready(page);
		await (phone ? topPage(page) : page.locator(".d-brand"))
			.getByRole("button", { name: "Rooms" })
			.click();
		await expect(page).toHaveURL(/#\/rooms/);
		const scope = () =>
			phone
				? topPage(page)
				: page.getByRole("main", { name: "Rooms and Swarm Boards" });
		await scope().locator('[data-room-slug="swarm-auth-migration"]').click();
		await expect(scope().locator(".rooms-goal-banner")).toContainText(
			"Coordinate JWT refresh mutex",
		);
		await expect(scope().locator(".rooms-pinned-strip")).toContainText(
			"Pinned briefs (2)",
		);
		if (phone) await expectNoHorizontalOverflow(page, VIEWPORTS.mini.width);
		else expect(await contrastFailures(page, ".rooms-page *")).toEqual([]);
		await scope().getByRole("button", { name: "@all", exact: true }).click();
		const msg = "@all Verify token refresh lock ordering before merge.";
		await scope().getByRole("textbox", { name: "Room message" }).fill(msg);
		await scope().getByRole("checkbox", { name: "Pin as brief" }).check();
		await scope().getByRole("button", { name: "Send", exact: true }).click();
		await expect(scope().locator(".rooms-pinned-strip")).toContainText(
			"Pinned briefs (3)",
		);
		await scope()
			.locator(".rooms-msg")
			.filter({ hasText: msg.slice(5) })
			.getByRole("button", { name: "Unpin", exact: true })
			.click();
		await expect(scope().locator(".rooms-pinned-strip")).toContainText(
			"Pinned briefs (2)",
		);

		await page.goto("/#/rooms");
		await scope()
			.getByRole("button", { name: "Committee", exact: true })
			.click();
		const cDlg = phone
			? page.getByTestId("rooms-committee-sheet")
			: page.getByRole("dialog", { name: "Start Committee Debate" });
		const topic = "Should room replay use sequence cursors or timestamps?";
		await cDlg.getByRole("textbox", { name: "Debate topic" }).fill(topic);
		await cDlg
			.getByRole("button", { name: "Start committee", exact: true })
			.click();
		await expect(scope().locator(".rooms-thread")).toContainText(topic);

		if (phone) await page.goto("/#/rooms");
		await scope().getByRole("button", { name: "Advisor", exact: true }).click();
		const aDlg = phone
			? page.getByTestId("rooms-advisor-sheet")
			: page.getByRole("dialog", { name: "Ask Read-Only Advisor" });
		const q = "Audit retry backoff bounds for half-open SSE streams.";
		await aDlg.getByRole("textbox", { name: "Question" }).fill(q);
		await aDlg
			.getByRole("button", { name: "Ask advisor", exact: true })
			.click();
		await expect(scope().locator(".rooms-thread")).toContainText(q);

		if (!phone) {
			await page.goto(
				`/#/a/${encodeURIComponent(await agentId(request, "name=apparish-auth"))}`,
			);
			await page.locator(".transcript .ev:visible").first().waitFor();
			await page.getByRole("button", { name: "Fork", exact: true }).click();
			const dlg = page.getByRole("dialog", { name: /Fork · apparish-auth/ });
			await dlg
				.getByRole("button", { name: "Ask Read-Only Advisor", exact: true })
				.click();
			await dlg
				.getByRole("textbox", { name: "Advisor question" })
				.fill("Double-check mutex edges.");
			await dlg
				.getByRole("button", { name: "Ask advisor", exact: true })
				.click();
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
	}) => {
		const phone = isPhone();
		if (phone) skipWithoutWebAuthn(browserName);
		await page.setViewportSize(phone ? VIEWPORTS.duoInner : VIEWPORTS.desktop);
		await setupPlatformPasskey(page, request, context);
		await page.goto(`${localhostBase()}/#/flightdeck`);
		const view = phone
			? topPage(page).getByTestId("flightdeck-phone")
			: page.getByRole("main", { name: "Flight Deck" });
		await expect(view.locator('[data-lane-slug="auth-rollout"]')).toBeVisible();

		await view.getByRole("button", { name: "Add task" }).click();
		const taskTitle = phone ? "Validate Duo layout" : "Implement passkey audit";
		await view.getByLabel("Task title").fill(taskTitle);
		await view.getByRole("button", { name: "Save task" }).click();
		await proveInSheet(page);
		await expect(
			view.locator(".fd-task").filter({ hasText: taskTitle }),
		).toBeVisible();
		const verifyCard = view.locator('[data-task-id="t_verify"]');
		await verifyCard.getByRole("button", { name: "Done" }).click();
		await expect(verifyCard).toContainText("done");
		if (!phone) {
			await view.getByRole("button", { name: "New lane" }).click();
			await view.getByLabel("Slug").fill("kernel-sync");
			await view.getByLabel("Title").fill("Kernel Sync");
			await view.getByRole("button", { name: "Create lane" }).click();
			await expect(
				view.locator('[data-lane-slug="kernel-sync"]'),
			).toBeVisible();
		}
		expect(
			await contrastFailures(page, phone ? ".fd-phone-body *" : ".fd-page *"),
		).toEqual([]);

		await view.getByRole("tab", { name: /^Schedules/ }).click();
		const sched = view.locator('[data-schedule-id="sched_monitor"]');
		for (const b of ["Pause", "Resume", "Run now", "Runs"])
			await sched.getByRole("button", { name: b }).click();
		await expect(sched).toContainText("triggered lane:auth-rollout");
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
