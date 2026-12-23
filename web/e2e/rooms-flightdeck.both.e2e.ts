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

test.describe("Groups, tasks and automations", () => {
	test.beforeEach(({ request }) => mockPost(request, "rooms/reset"));
	test.afterEach(({ request }) => restoreMock(request));

	test("long pinned briefs leave the full room scrollable above the composer", async ({
		page,
	}) => {
		const phone = isPhone();
		await page.setViewportSize(phone ? VIEWPORTS.mini : VIEWPORTS.laptop);
		await page.route(
			"**/api/v1/rooms/swarm-auth-migration?*",
			async (route) => {
				const response = await route.fetch();
				const detail = await response.json();
				detail.pinned[0].body = "Long pinned brief\n".repeat(65);
				await route.fulfill({ response, json: detail });
			},
		);
		await page.goto("/#/rooms");
		const scope = phone
			? topPage(page)
			: page.getByRole("main", { name: "Groups" });
		await scope.locator('[data-room-slug="swarm-auth-migration"]').click();
		await expect(scope.locator(".rooms-pinned-strip")).toContainText(
			"Long pinned brief",
		);
		const send = scope.getByRole("button", { name: "Send", exact: true });
		// WebKit rounds fractional button edges in IntersectionObserver.
		await expect(send).toBeInViewport({ ratio: 0.999 });
		const last = scope.locator(".rooms-msg").last();
		if (phone) {
			const members = scope.locator(".rooms-tools summary");
			await members.click();
			await expect(
				scope.getByRole("group", { name: "Group members" }),
			).toBeVisible();
			await members.click();
			await scope.getByRole("button", { name: "Latest", exact: true }).click();
		} else {
			await scope.locator(".rooms-scroll").hover();
			await page.mouse.wheel(0, 5000);
		}
		await expect(last).toBeInViewport();
		await expect(scope.locator(".rooms-goal-banner")).not.toBeInViewport();
		await expect(send).toBeInViewport({ ratio: 0.999 });
		const scroll = scope.locator(".rooms-scroll");
		await scroll.evaluate((el) => {
			el.scrollTop = el.scrollHeight;
		});
		await expect
			.poll(async () =>
				last.evaluate(
					(el) =>
						el.getBoundingClientRect().bottom <=
						el
							.closest(".rooms-workspace")!
							.querySelector(".rooms-composer")!
							.getBoundingClientRect().top +
							1,
				),
			)
			.toBe(true);
		await scroll.evaluate((el) => {
			el.scrollTop = 0;
		});
		await expect(scope.locator(".rooms-goal-banner")).toBeInViewport();
		if (phone) await expectNoHorizontalOverflow(page, VIEWPORTS.mini.width);
	});

	test("destructive group actions ask first, and a group opens at its latest message", async ({
		page,
	}) => {
		const phone = isPhone();
		const writes: string[] = [];
		page.on("request", (r) => {
			if (r.method() !== "GET" && /api\/v1\/rooms/.test(r.url()))
				writes.push(r.url());
		});
		await page.goto("/#/rooms/swarm-auth-migration");
		const scope = phone
			? topPage(page)
			: page.getByRole("main", { name: "Groups" });
		await expect(scope.locator(".rooms-msg").last()).toBeInViewport();
		if (phone) {
			await scope.getByRole("button", { name: "Group actions" }).click();
			await page
				.getByRole("button", { name: "Archive group", exact: true })
				.click();
		} else
			await scope.getByRole("button", { name: "Archive", exact: true }).click();
		// Desktop: a dialog named by the question. Phone: a sheet with it on top.
		const asks = (question: RegExp) =>
			phone
				? page.getByText(question)
				: page.getByRole("alertdialog", { name: question });
		await expect(asks(/^Archive “.+”\?$/)).toBeVisible();
		await page.getByRole("button", { name: "Cancel", exact: true }).click();
		if (!phone) {
			await scope.getByRole("button", { name: "Clear", exact: true }).click();
			await expect(asks(/^Clear the goal of “.+”\?$/)).toBeVisible();
			await page.getByRole("button", { name: "Cancel", exact: true }).click();
			await scope
				.getByRole("button", { name: /^Remove / })
				.first()
				.click();
			await expect(asks(/^Remove .+ from “.+”\?$/)).toBeVisible();
			await page.getByRole("button", { name: "Cancel", exact: true }).click();
		}
		expect(writes).toEqual([]);
	});

	test("group mentions, pins, panel and direct review", async ({
		page,
		request,
	}) => {
		const phone = isPhone();
		await page.setViewportSize(phone ? VIEWPORTS.mini : VIEWPORTS.desktop);
		await ready(page);
		await page
			.getByRole("navigation", { name: "Agent actions" })
			.getByRole("button", { name: "Groups" })
			.click();
		await expect(page).toHaveURL(/#\/rooms/);
		const scope = () =>
			phone ? topPage(page) : page.getByRole("main", { name: "Groups" });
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
		const field = scope().getByRole("textbox", { name: "Group message" });
		// Under 16px, iOS zooms the page when the field takes focus.
		if (phone)
			expect(
				await field.evaluate((el) => parseFloat(getComputedStyle(el).fontSize)),
			).toBeGreaterThanOrEqual(16);
		await field.fill(msg);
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
			.getByRole("button", { name: "Request review", exact: true })
			.click();
		const cDlg = phone
			? page.getByTestId("rooms-advisor-sheet")
			: page.getByRole("dialog", { name: "Request review" });
		await cDlg.getByRole("button", { name: "Panel", exact: true }).click();
		const topic = "Should room replay use sequence cursors or timestamps?";
		await cDlg.getByRole("textbox", { name: "Review question" }).fill(topic);
		await cDlg
			.getByRole("button", { name: "Start panel review", exact: true })
			.click();
		await expect(scope().locator(".rooms-thread")).toContainText(topic);

		if (phone) await page.goto("/#/rooms");
		await scope()
			.getByRole("button", { name: "Request review", exact: true })
			.click();
		const aDlg = phone
			? page.getByTestId("rooms-advisor-sheet")
			: page.getByRole("dialog", { name: "Request review" });
		const created: string[] = [];
		page.on("request", (req) => {
			if (
				req.method() === "POST" &&
				/api\/v1\/(rooms|lanes|schedules)/.test(req.url())
			)
				created.push(req.url());
		});
		const q = "Audit retry backoff bounds for half-open SSE streams.";
		await aDlg.getByRole("textbox", { name: "Question" }).fill(q);
		await aDlg
			.getByRole("combobox", { name: /^Reviewer/ })
			.selectOption({ index: 1 });
		await aDlg
			.getByRole("button", { name: "Request review", exact: true })
			.click();
		await expect(page).toHaveURL(/#\/a\//);
		expect(created).toEqual([]);

		if (!phone) {
			await page.goto(
				`/#/a/${encodeURIComponent(await agentId(request, "name=apparish-auth"))}`,
			);
			await page.locator(".transcript .ev:visible").first().waitFor();
			// Tree rows have "More actions for <name>"; this is the session's.
			await page
				.getByRole("button", { name: "More actions", exact: true })
				.click();
			await page.getByRole("menuitem", { name: "Request review" }).click();
			const review = page.getByRole("dialog", { name: "Request review" });
			await expect(
				review.getByRole("combobox", { name: /Subject session/ }),
			).toHaveValue(await agentId(request, "name=apparish-auth"));
		}
	});

	test("tasks, schedules and workflows keep their existing links", async ({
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
		let view = phone
			? topPage(page).getByTestId("flightdeck-phone")
			: page.getByRole("main", { name: "Tasks" });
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
		await expect(verifyCard.locator(".ds-pill.ds-tone-ok")).toHaveText("Done");
		if (!phone) {
			await view.getByRole("button", { name: "New list" }).click();
			await view.getByLabel("Title").fill("Kernel Sync");
			await view.getByRole("button", { name: "Create list" }).click();
			await expect(
				view.locator('[data-lane-slug="kernel-sync"]'),
			).toBeVisible();
		}
		expect(
			await contrastFailures(page, phone ? ".fd-phone-body *" : ".fd-page *"),
		).toEqual([]);

		await page.goto(`${localhostBase()}/#/flightdeck?tab=schedules`);
		view = phone
			? topPage(page).getByTestId("flightdeck-phone")
			: page.getByRole("main", { name: "Automations" });
		await expect(view.getByRole("tab", { name: /^Schedules/ })).toHaveAttribute(
			"aria-selected",
			"true",
		);
		const sched = view.locator('[data-schedule-id="sched_monitor"]');
		for (const b of ["Pause", "Resume", "Run now", "Runs"])
			await sched.getByRole("button", { name: b }).click();
		await expect(sched).toContainText("triggered lane:auth-rollout");
		// Delete asks first: one click or tap changes nothing.
		await sched.getByRole("button", { name: /^Delete/ }).click();
		await expect(
			page.getByText("Delete schedule “", { exact: false }).first(),
		).toBeVisible();
		await page.getByRole("button", { name: "Cancel", exact: true }).click();
		await expect(sched).toBeVisible();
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
