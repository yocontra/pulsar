import {
	agentId,
	expect,
	localhostBase,
	proveInSheet,
	ready,
	test,
} from "./fixtures.ts";
import {
	allow409,
	apiPost,
	expectNoHorizontalOverflow,
	isPhone,
	mockPost,
	restoreMock,
	setupPlatformPasskey,
	skipWithoutWebAuthn,
	topPage,
	VIEWPORTS,
	withMockSession,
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

	test("a message in another group keeps the open group and its draft", async ({
		page,
		request,
	}) => {
		test.skip(isPhone(), "The phone opens a group from its list.");
		await page.goto("/#/rooms");
		const scope = page.getByRole("main", { name: "Groups" });
		const title = scope.locator(".rooms-board-head h2");
		await expect(title).toHaveText("Auth Migration Swarm");
		const field = scope.getByRole("textbox", { name: "Group message" });
		await field.fill("only for the auth group");
		await apiPost(request, "/api/v1/rooms/ops-release/messages", {
			body: "Release is ready",
		});
		await expect(scope.locator("[data-room-slug]").first()).toHaveAttribute(
			"data-room-slug",
			"ops-release",
		);
		await expect(title).toHaveText("Auth Migration Swarm");
		await expect(field).toHaveValue("only for the auth group");
	});

	test("an unsent message stays with its group", async ({ page }) => {
		test.skip(isPhone(), "The phone shows one group on each page.");
		await page.goto("/#/rooms/swarm-auth-migration");
		const scope = page.getByRole("main", { name: "Groups" });
		const title = scope.locator(".rooms-board-head h2");
		const open = async (slug: string, name: string) => {
			await scope.locator(`[data-room-slug="${slug}"]`).click();
			await expect(title).toHaveText(name);
		};
		await open("ops-release", "Ops Release");
		await open("swarm-auth-migration", "Auth Migration Swarm");
		const field = scope.getByRole("textbox", { name: "Group message" });
		const pin = scope.getByRole("checkbox", { name: "Pin as brief" });
		await field.fill("only for the auth group");
		await pin.check();
		await open("ops-release", "Ops Release");
		await expect(field).toHaveValue("");
		await expect(pin).not.toBeChecked();
		await open("swarm-auth-migration", "Auth Migration Swarm");
		await expect(field).toHaveValue("only for the auth group");
	});

	test("a goal change by an agent keeps the goal edit", async ({
		page,
		request,
	}) => {
		const phone = isPhone();
		await page.goto("/#/rooms/ops-release");
		const scope = phone
			? topPage(page)
			: page.getByRole("main", { name: "Groups" });
		if (phone) {
			await scope.getByRole("button", { name: "Group actions" }).click();
			await page
				.getByRole("button", { name: "Edit goal", exact: true })
				.click();
		} else await scope.getByRole("button", { name: "Edit goal" }).click();
		const goal = scope.getByRole("textbox", { name: "Group goal" });
		await goal.fill("My new goal");
		const read = page.waitForResponse(
			async (r) =>
				/\/rooms\/ops-release\?/.test(r.url()) &&
				(await r.text()).includes("Goal from an agent"),
		);
		await apiPost(request, "/api/v1/rooms", {
			slug: "ops-release",
			goal: "Goal from an agent",
		});
		await read;
		await page.waitForTimeout(200);
		await expect(goal).toHaveValue("My new goal");
		await scope.getByRole("button", { name: "Cancel", exact: true }).click();
		await expect(scope.locator(".rooms-goal-banner")).toContainText(
			"Goal from an agent",
		);
	});

	test("an archived group does not offer a goal edit that restores it", async ({
		page,
		request,
	}) => {
		const phone = isPhone();
		await apiPost(request, "/api/v1/rooms/ops-release/archive");
		await page.goto("/#/rooms/ops-release");
		const scope = phone
			? topPage(page)
			: page.getByRole("main", { name: "Groups" });
		if (phone)
			await scope.getByRole("button", { name: "Group actions" }).click();
		await expect(
			page.getByRole("button", { name: /^Restore(?: group)?$/ }),
		).toBeVisible();
		await expect(
			page.getByRole("button", { name: /^(?:(?:Edit|Set|Clear) goal|Clear)$/ }),
		).toHaveCount(0);
	});

	test("groups accept titles in any script and titles that share an address", async ({
		page,
		errors,
	}) => {
		const phone = isPhone();
		const slugs: string[] = [];
		await page.route("**/api/v1/rooms", async (route) => {
			if (route.request().method() !== "POST") return route.fallback();
			const { slug } = route.request().postDataJSON();
			if (slugs.includes(slug))
				return route.fulfill({
					status: 409,
					json: { error: { code: "conflict", message: "in use" } },
				});
			slugs.push(slug);
			return route.fallback();
		});
		const create = async (title: string) => {
			await page.goto("/#/rooms");
			await page
				.getByRole("button", { name: phone ? "New group" : /New group/ })
				.first()
				.click();
			await page.getByRole("textbox", { name: "Title" }).fill(title);
			await page.getByRole("button", { name: "Create group" }).click();
		};
		for (const title of ["Миграция", "C++", "C#"]) {
			await create(title);
			await expect(page).toHaveURL(/#\/rooms\/./);
			await expect(
				phone
					? topPage(page).getByText(title, { exact: true }).first()
					: page.locator(".rooms-board-head h2"),
			).toHaveText(title);
		}
		expect(new Set(slugs).size).toBe(3);
		for (const slug of slugs)
			expect(slug).toMatch(/^[a-z0-9][a-z0-9_-]{0,63}$/);
		await create("C#");
		await expect(page.getByRole("alert")).toContainText(
			"A group with this title already exists.",
		);
		allow409(errors);
	});

	test("a task list accepts a title in any script", async ({
		page,
		request,
	}) => {
		await withMockSession(page, request);
		await page.evaluate(() => {
			location.hash = "#/flightdeck";
		});
		const view = isPhone()
			? topPage(page).getByTestId("flightdeck-phone")
			: page.getByRole("main", { name: "Tasks" });
		await view.getByRole("button", { name: "New list" }).click();
		await view.getByLabel("Title").fill("認証の移行");
		await view.getByRole("button", { name: "Create list" }).click();
		await expect(
			view.getByRole("region", { name: "Selected tasks" }),
		).toContainText("認証の移行");
	});

	test("a cancelled new task list keeps the open list", async ({
		page,
		request,
		context,
	}) => {
		test.skip(isPhone(), "The phone uses the same task lists.");
		await setupPlatformPasskey(page, request, context);
		await page.goto(`${localhostBase()}/#/flightdeck`);
		const view = page.getByRole("main", { name: "Tasks" });
		const shown = view
			.getByRole("region", { name: "Selected tasks" })
			.locator(".fd-title")
			.first();
		await expect(shown).toBeVisible();
		const before = await shown.textContent();
		await view.getByRole("button", { name: "New list" }).click();
		await view.getByLabel("Title").fill("Later");
		await view.getByRole("button", { name: "Create list" }).click();
		const sheet = page.getByRole("dialog", { name: "Confirm it's you" });
		await sheet
			.getByRole("button", { name: /close|cancel/i })
			.first()
			.click();
		await expect(sheet).toHaveCount(0);
		await expect(shown).toHaveText(before!);
	});

	test("a failed refresh keeps the open schedule form", async ({
		page,
		errors,
	}) => {
		await page.goto("/#/flightdeck?tab=schedules");
		const view = isPhone()
			? topPage(page).getByTestId("flightdeck-phone")
			: page.getByRole("main", { name: "Automations" });
		await view.getByRole("button", { name: "New schedule" }).click();
		const name = view.getByLabel("Name");
		await name.fill("Nightly check");
		await page.route("**/api/v1/workflows", (route) => route.abort());
		await view.getByRole("button", { name: "Refresh Automations" }).click();
		const alert = view.getByRole("alert");
		await expect(alert).toContainText("Couldn't load automations");
		await expect(name).toHaveValue("Nightly check");
		await page.unroute("**/api/v1/workflows");
		await alert.getByRole("button", { name: /Retry|Try again/ }).click();
		await expect(alert).toHaveCount(0);
		await expect(name).toHaveValue("Nightly check");
		// The failed request is the subject of this test.
		errors.length = 0;
	});

	test("key hints use Ctrl off the Mac", async ({ page }) => {
		test.skip(isPhone(), "The phone shows no key hints.");
		await page.addInitScript(() =>
			Object.defineProperty(navigator, "platform", { get: () => "Win32" }),
		);
		await page.goto("/#/rooms");
		await expect(page.locator(".rooms-composer")).toContainText(
			"Ctrl+Enter to send",
		);
		await expect(
			page.getByRole("button", { name: "Usage", exact: true }).first(),
		).toHaveAttribute("title", "Usage (Ctrl+U)");
		await page.goto("/#/broadcast?s=project%3Dapparish");
		await expect(page.locator(".bc-send-btn")).toContainText("Ctrl+Enter");
	});
});
