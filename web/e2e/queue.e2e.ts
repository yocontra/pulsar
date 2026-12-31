import { describe, expect, proveInSheet, test } from "./fixtures.ts";
import {
	allow409,
	expectToast,
	isPhone,
	mockPost,
	openAgent,
	setupPlatformPasskey,
} from "./helpers.ts";

describe("queue strip", () => {
	test.afterEach(async ({ request }) => {
		await mockPost(request, "queue", { reset: true });
	});

	test("lists waiting messages; edit, cancel and send now", async ({
		browser,
		screen,
		request,
		app,
	}) => {
		const createdAt = Date.now();
		await browser.clock.setFixedTime(createdAt);
		await mockPost(request, "queue", {
			reset: true,
			agent: "codex@apparish",
			items: [
				{ body: "Run the billing tests next", state: "next-turn", createdAt },
				{
					body: "Pause refresh() changes",
					state: "held",
					mine: false,
					from: { id: "claude:9", name: "apparish-auth" },
				},
				{ body: "Then rebase on main", state: "idle" },
			],
		});
		await setupPlatformPasskey(browser, request, app.baseUrl);
		await openAgent(
			browser,
			request,
			"name=codex@apparish branch=feat/billing",
			{
				localhost: true,
				baseUrl: app.baseUrl,
			},
		);
		const head = browser.locator('[data-testid="queue-strip"] .q-head');
		if (await isPhone(browser))
			await expect(head).toHaveAttribute("aria-expanded", "false");
		await expect(
			browser.locator('[data-testid="queue-strip"] .q-title'),
		).toHaveText("Queued (3)");
		if ((await head.getAttribute("aria-expanded")) !== "true")
			await head.click();
		const strip = screen.getByTestId("queue-strip");
		const mine = browser
			.locator('[data-testid="queue-strip"] .q-row')
			.filter({ hasText: "Run the billing tests next" });
		await expect(
			browser
				.locator('[data-testid="queue-strip"] .q-row')
				.filter({ hasText: "Run the billing tests next" }),
		).toContainText("Next turn");
		await expect(
			browser
				.locator('[data-testid="queue-strip"] .q-row')
				.filter({ hasText: "Pause refresh() changes" }),
		).toContainText("Held");
		await expect(
			browser
				.locator('[data-testid="queue-strip"] .q-row')
				.filter({ hasText: "Then rebase on main" }),
		).toContainText("Waiting for idle");

		await mine.getByRole("button", { name: /^Edit/ }).click();
		await strip
			.getByRole("textbox", { name: "Edit message" })
			.fill("Run the billing and auth tests next");
		await strip.getByRole("button", { name: "Save" }).click();
		await browser
			.locator('[data-testid="queue-strip"] .q-row')
			.filter({ hasText: "Run the billing and auth tests next" })
			.getByRole("button", { name: /^Remove:/ })
			.click();
		await expect(
			browser.locator('[data-testid="queue-strip"] .q-title'),
		).toHaveText("Queued (3)");
		await screen.getByRole("button", { name: "Remove message" }).click();
		await expect(
			browser.locator('[data-testid="queue-strip"] .q-title'),
		).toHaveText("Queued (2)");

		await browser
			.locator('[data-testid="queue-strip"] .q-row')
			.filter({ hasText: "Pause refresh() changes" })
			.getByRole("button", { name: /^Send now/ })
			.click();
		await proveInSheet(screen);
		await expect(
			browser
				.locator('[data-testid="queue-strip"] .q-row')
				.filter({ hasText: "Pause refresh() changes" }),
		).toHaveCount(0);
		await expect(
			browser.locator('[data-testid="queue-strip"] .q-title'),
		).toHaveText("Queued (1)");
	});

	test("a message that is being sent now cannot be sent again", async ({
		browser,
		request,
		app,
	}) => {
		await mockPost(request, "queue", {
			reset: true,
			agent: "codex@apparish",
			items: [{ body: "Stop and read this", state: "next-turn", steers: true }],
		});
		let posts = 0;
		await browser.route("**/promote", async (r) => {
			if (r.request.method === "POST") posts++;
			await r.continue();
		});
		await openAgent(
			browser,
			request,
			"name=codex@apparish branch=feat/billing",
			{
				localhost: true,
				baseUrl: app.baseUrl,
			},
		);
		const head = browser.locator('[data-testid="queue-strip"] .q-head');
		if ((await head.getAttribute("aria-expanded")) !== "true")
			await head.click();
		const mine = browser
			.locator('[data-testid="queue-strip"] .q-row')
			.filter({ hasText: "Stop and read this" });
		const send = mine.getByRole("button", { name: /^Send now/ });
		await send.dblclick();
		await expect(mine.getByRole("status")).toHaveText("Sending now");
		await expect(mine).toContainText("Waiting for the next model call");
		await expect(send).toHaveCount(0);
		await expect(mine.getByRole("button", { name: /^Remove:/ })).toBeEnabled();
		expect(posts).toBe(1);
	});

	test("an edit is saved once when the shortcut repeats", async ({
		browser,
		screen,
		request,
	}) => {
		await mockPost(request, "queue", {
			reset: true,
			agent: "codex@apparish",
			items: [{ body: "Fix the typo", state: "next-turn" }],
		});
		let posts = 0;
		const hold = Promise.withResolvers<void>();
		await browser.route("**/queue/*/edit", async (r) => {
			posts++;
			await hold.promise;
			await r.abort().catch(() => {});
		});
		try {
			await openAgent(
				browser,
				request,
				"name=codex@apparish branch=feat/billing",
				{ session: true },
			);
			const head = browser.locator('[data-testid="queue-strip"] .q-head');
			if ((await head.getAttribute("aria-expanded")) !== "true")
				await head.click();
			await browser
				.locator('[data-testid="queue-strip"] .q-row')
				.filter({ hasText: "Fix the typo" })
				.getByRole("button", { name: /^Edit/ })
				.click();
			const field = screen
				.getByTestId("queue-strip")
				.getByRole("textbox", { name: "Edit message" });
			await field.fill("Fix both typos");
			await field.press("ControlOrMeta+Enter");
			await expect.poll(() => posts).toBe(1);
			await field.press("ControlOrMeta+Enter");
			expect(posts).toBe(1);
		} finally {
			hold.resolve();
		}
	});

	test("Undo puts a removed message back, or keeps its text", async ({
		browser,
		screen,
		request,
		errors,
	}) => {
		const body = "Ship the hotfix notes";
		await mockPost(request, "queue", {
			reset: true,
			agent: "codex@apparish",
			items: [{ body, state: "next-turn", priority: "fyi" }],
		});
		const id = await openAgent(
			browser,
			request,
			"name=codex@apparish branch=feat/billing",
		);
		const open = async () => {
			await expect(
				browser.locator('[data-testid="queue-strip"] .q-title'),
			).toHaveText("Queued (1)");
			const head = browser.locator('[data-testid="queue-strip"] .q-head');
			if ((await head.getAttribute("aria-expanded")) !== "true")
				await head.click();
		};
		const remove = async () => {
			await open();
			await browser
				.locator('[data-testid="queue-strip"] .q-row')
				.filter({ hasText: body })
				.getByRole("button", { name: /^Remove:/ })
				.click();
			await screen.getByRole("button", { name: "Remove message" }).click();
			const toast = await expectToast(browser, "Message removed");
			await expect(screen.getByTestId("queue-strip")).toHaveCount(0);
			return toast.getByRole("button", { name: "Undo" });
		};

		const sent = browser.waitForRequest(
			(r) => r.url.endsWith("/api/v1/send") && r.method === "POST",
		);
		await (await remove()).click();
		expect(JSON.parse((await sent).postData ?? "{}")).toMatchObject({
			ids: [id],
			body,
			priority: "fyi",
		});
		await expectToast(browser, "Message is back in the queue");
		await open();
		await expect(
			browser.locator('[data-testid="queue-strip"] .q-row .q-prio').first(),
		).toHaveText("Don't wake");

		await browser.route("**/api/v1/send", (route) =>
			route.fulfill({
				status: 409,
				json: { error: { code: "conflict", message: "boom at queue.ts:1" } },
			}),
		);
		await (await remove()).click();
		const failed = await expectToast(
			browser,
			/^Couldn't put the message back in the queue\./,
		);
		await expect(failed).toContainText("The text is in the message field.");
		await expect(failed).not.toContainText("boom");
		await expect(browser.locator(".composer-input").last()).toHaveValue(body);
		allow409(errors);
	});
});
