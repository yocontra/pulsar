import {
	agentId,
	allowError,
	describe,
	expect,
	localhostBase,
	proveInSheet,
	ready,
	test,
} from "./fixtures.ts";
import {
	allow409,
	apiPost,
	mockPost,
	restoreMock,
	setupPlatformPasskey,
} from "./helpers.ts";

describe("Groups, tasks and automations", () => {
	test.beforeEach(async ({ request }) => {
		await mockPost(request, "rooms/reset");
	});
	test.afterEach(({ request }) => restoreMock(request));

	test("destructive group actions ask first, and a group opens at its latest message", async ({
		browser,
		screen,
	}) => {
		const writes: string[] = [];
		await browser.route("**/api/v1/rooms**", async (r) => {
			if (r.request.method !== "GET") writes.push(r.request.url);
			await r.continue();
		});
		await browser.goto("/#/rooms/swarm-auth-migration");
		const scope = screen.getByRole("main", { name: "Groups" });
		await expect(browser.locator(".rooms-msg").last()).toBeInViewport();
		await scope.getByRole("button", { name: "Archive" }).click();
		await expect(
			screen.getByRole("alertdialog", { name: /^Archive “.+”\?$/ }),
		).toBeVisible();
		await screen.getByRole("button", { name: "Cancel" }).click();
		await scope.getByRole("button", { name: "Clear" }).click();
		await expect(
			screen.getByRole("alertdialog", { name: /^Clear the goal of “.+”\?$/ }),
		).toBeVisible();
		await screen.getByRole("button", { name: "Cancel" }).click();
		await scope
			.getByRole("button", { name: /^Remove / })
			.first()
			.click();
		await expect(
			screen.getByRole("alertdialog", { name: /^Remove .+ from “.+”\?$/ }),
		).toBeVisible();
		await screen.getByRole("button", { name: "Cancel" }).click();
		expect(writes).toEqual([]);
	});

	test("group mentions, pins, panel and direct review", async ({
		browser,
		screen,
		request,
	}) => {
		await ready(browser);
		await screen
			.getByRole("navigation", { name: "Agent actions" })
			.getByRole("button", { name: "Groups" })
			.click();
		await expect(browser).toHaveURL(/#\/rooms/);
		const scope = screen.getByRole("main", { name: "Groups" });
		await browser.locator('[data-room-slug="swarm-auth-migration"]').click();
		await expect(browser.locator(".rooms-goal-banner")).toContainText(
			"Coordinate JWT refresh mutex",
		);
		await expect(browser.locator(".rooms-pinned-strip")).toContainText(
			"Pinned briefs (2)",
		);
		await scope.getByRole("button", { name: "@all" }).click();
		const msg = "@all Verify token refresh lock ordering before merge.";
		await scope.getByRole("textbox", { name: "Group message" }).fill(msg);
		await scope.getByRole("checkbox", { name: "Pin as brief" }).check();
		await scope.getByRole("button", { name: "Send" }).click();
		await expect(browser.locator(".rooms-pinned-strip")).toContainText(
			"Pinned briefs (3)",
		);
		await browser
			.locator(".rooms-msg")
			.filter({ hasText: msg.slice(5) })
			.getByRole("button", { name: "Unpin" })
			.click();
		await expect(browser.locator(".rooms-pinned-strip")).toContainText(
			"Pinned briefs (2)",
		);

		await browser.goto("/#/rooms");
		await scope.getByRole("button", { name: "Request review" }).click();
		const cDlg = screen.getByRole("dialog", { name: "Request review" });
		await cDlg.getByRole("button", { name: "Panel" }).click();
		const topic = "Should room replay use sequence cursors or timestamps?";
		await cDlg.getByRole("textbox", { name: "Review question" }).fill(topic);
		await cDlg.getByRole("button", { name: "Start panel review" }).click();
		await expect(browser.locator(".rooms-thread")).toContainText(topic);

		await scope.getByRole("button", { name: "Request review" }).click();
		const aDlg = screen.getByRole("dialog", { name: "Request review" });
		const created: string[] = [];
		await browser.route("**/api/v1/**", async (req) => {
			if (
				req.request.method === "POST" &&
				/api\/v1\/(rooms|lanes|schedules)/.test(req.request.url)
			)
				created.push(req.request.url);
			await req.continue();
		});
		await aDlg
			.getByRole("textbox", { name: "Question" })
			.fill("Audit retry backoff bounds for half-open SSE streams.");
		await aDlg.getByRole("combobox", { name: /^Reviewer/ }).selectOption({
			index: 1,
		});
		await aDlg.getByRole("button", { name: "Request review" }).click();
		await expect(browser).toHaveURL(/#\/a\//);
		expect(created).toEqual([]);

		const authId = await agentId(request, "name=apparish-auth");
		await browser.goto(`/#/a/${encodeURIComponent(authId)}`);
		await browser.locator(".transcript .ev").first().waitFor();
		await screen.getByRole("button", { name: "More actions" }).click();
		await screen.getByRole("menuitem", { name: "Request review" }).click();
		await expect(
			screen
				.getByRole("dialog", { name: "Request review" })
				.getByRole("combobox", { name: /Subject session/ }),
		).toHaveValue(authId);
	});

	test("tasks, schedules and workflows keep their existing links", async ({
		browser,
		screen,
		request,
		app,
	}) => {
		const local = localhostBase(app.baseUrl);
		await setupPlatformPasskey(browser, request, app.baseUrl);
		await browser.goto(`${local}/#/flightdeck`);
		const view = screen.getByRole("main", { name: "Tasks" });
		await expect(
			browser.locator('[data-lane-slug="auth-rollout"]'),
		).toBeVisible();
		await view.getByRole("button", { name: "Add task" }).click();
		await view.getByLabel("Task title").fill("Implement passkey audit");
		await view.getByRole("button", { name: "Save task" }).click();
		await proveInSheet(screen);
		await expect(
			browser
				.locator(".fd-task")
				.filter({ hasText: "Implement passkey audit" }),
		).toBeVisible();
		await browser
			.locator('[data-task-id="t_verify"]')
			.getByRole("button", { name: "Done" })
			.click();
		await expect(
			browser.locator('[data-task-id="t_verify"] .ds-pill.ds-tone-ok'),
		).toHaveText("Done");
		await view.getByRole("button", { name: "New list" }).click();
		await view.getByLabel("Title").fill("Kernel Sync");
		await view.getByRole("button", { name: "Create list" }).click();
		await expect(
			browser.locator('[data-lane-slug="kernel-sync"]'),
		).toBeVisible();

		await browser.goto(`${local}/#/flightdeck?tab=schedules`);
		const auto = screen.getByRole("main", { name: "Automations" });
		await expect(auto.getByRole("tab", { name: /^Schedules/ })).toHaveAttribute(
			"aria-selected",
			"true",
		);
		const sched = browser.locator('[data-schedule-id="sched_monitor"]');
		for (const b of ["Pause", "Resume", "Run now", "Runs"])
			await sched.getByRole("button", { name: b }).click();
		await expect(sched).toContainText("triggered lane:auth-rollout");
		await sched.getByRole("button", { name: /^Delete/ }).click();
		await expect(
			screen.getByText("Delete schedule “", { exact: false }).first(),
		).toBeVisible();
		await screen.getByRole("button", { name: "Cancel" }).click();
		await expect(sched).toBeVisible();
		await auto.getByRole("tab", { name: /^Workflows/ }).click();
		await browser
			.locator('[data-workflow-name="release-check"]')
			.getByRole("button", { name: "Run" })
			.click();
		await expect(
			auto.getByRole("region", { name: "Workflow runs" }),
		).toContainText("release-check: checks green");
	});

	test("drafts stay scoped per group and archived groups hide goal edits", async ({
		browser,
		screen,
		request,
	}) => {
		await browser.goto("/#/rooms/swarm-auth-migration");
		const scope = screen.getByRole("main", { name: "Groups" });
		const title = browser.locator(".rooms-board-head h2");
		await expect(title).toHaveText("Auth Migration Swarm");
		const field = scope.getByRole("textbox", { name: "Group message" });
		const pin = scope.getByRole("checkbox", { name: "Pin as brief" });
		await field.fill("only for the auth group");
		await pin.check();
		await apiPost(request, "/api/v1/rooms/ops-release/messages", {
			body: "Release is ready",
		});
		await expect(browser.locator("[data-room-slug]").first()).toHaveAttribute(
			"data-room-slug",
			"ops-release",
		);
		await expect(title).toHaveText("Auth Migration Swarm");
		await expect(field).toHaveValue("only for the auth group");
		await browser.locator('[data-room-slug="ops-release"]').click();
		await expect(title).toHaveText("Ops Release");
		await expect(field).toHaveValue("");
		await expect(pin).not.toBeChecked();
		await browser.locator('[data-room-slug="swarm-auth-migration"]').click();
		await expect(field).toHaveValue("only for the auth group");

		await apiPost(request, "/api/v1/rooms/ops-release/archive");
		await browser.goto("/#/rooms/ops-release");
		await expect(
			screen.getByRole("button", { name: /^Restore(?: group)?$/ }),
		).toBeVisible();
		await expect(
			screen.getByRole("button", {
				name: /^(?:(?:Edit|Set|Clear) goal|Clear)$/,
			}),
		).toHaveCount(0);
	});

	test("groups accept Unicode/colliding titles and reject duplicate slugs", async ({
		browser,
		screen,
		errors,
	}) => {
		const slugs: string[] = [];
		await browser.route("**/api/v1/rooms", async (route) => {
			if (route.request.method !== "POST") return route.fallback();
			const { slug } = JSON.parse(route.request.postData ?? "{}");
			if (slugs.includes(slug))
				return route.fulfill({
					status: 409,
					json: { error: { code: "conflict", message: "in use" } },
				});
			slugs.push(slug);
			return route.fallback();
		});
		const create = async (title: string) => {
			await browser.goto("/#/rooms");
			await screen
				.getByRole("button", { name: /New group/ })
				.first()
				.click();
			await screen.getByRole("textbox", { name: "Title" }).fill(title);
			await screen.getByRole("button", { name: "Create group" }).click();
		};
		for (const title of ["Миграция", "C++", "C#"]) {
			await create(title);
			await expect(browser).toHaveURL(/#\/rooms\/./);
			await expect(browser.locator(".rooms-board-head h2")).toHaveText(title);
		}
		expect(new Set(slugs).size).toBe(3);
		for (const slug of slugs)
			expect(slug).toMatch(/^[a-z0-9][a-z0-9_-]{0,63}$/);
		await create("C#");
		await expect(screen.getByRole("alert")).toContainText(
			"A group with this title already exists.",
		);
		allow409(errors);
	});

	test("a failed refresh keeps the open schedule form", async ({
		browser,
		screen,
		errors,
	}) => {
		await browser.goto("/#/flightdeck?tab=schedules");
		const view = screen.getByRole("main", { name: "Automations" });
		await view.getByRole("button", { name: "New schedule" }).click();
		const name = view.getByLabel("Name");
		await name.fill("Nightly check");
		await browser.route("**/api/v1/workflows", (route) => route.abort());
		await view.getByRole("button", { name: "Refresh Automations" }).click();
		const alert = view.getByRole("alert");
		await expect(alert).toContainText("Couldn't load automations");
		await expect(name).toHaveValue("Nightly check");
		await browser.unroute("**/api/v1/workflows");
		await alert.getByRole("button", { name: /Retry|Try again/ }).click();
		await expect(alert).toHaveCount(0);
		await expect(name).toHaveValue("Nightly check");
		allowError(errors, /Failed to fetch|ERR_FAILED|Failed to load resource/);
	});
});
