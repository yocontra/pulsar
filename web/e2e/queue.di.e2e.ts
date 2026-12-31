import type { Page } from "@playwright/test";
import { expect, proveInSheet, test } from "./fixtures.ts";
import {
	allow409,
	expectToast,
	isPhone,
	mockPost,
	openAgent,
	setupPlatformPasskey,
} from "./helpers.ts";
import { contrastFailures } from "./ui-audit.ts";

const strip = (page: Page) => page.getByTestId("queue-strip");
const row = (page: Page, text: string) =>
	strip(page).locator(".q-row", { hasText: text });

test.describe("queue strip", () => {
	test.afterEach(({ request }) => mockPost(request, "queue", { reset: true }));

	test("lists waiting messages; edit, cancel and send now", async ({
		page,
		request,
		context,
	}) => {
		const createdAt = Date.now();
		await page.clock.setFixedTime(createdAt);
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
		await setupPlatformPasskey(page, request, context);
		await openAgent(page, request, "name=codex@apparish branch=feat/billing", {
			localhost: true,
		});
		if (isPhone())
			await expect(strip(page).locator(".q-head")).toHaveAttribute(
				"aria-expanded",
				"false",
			);
		await expect(strip(page).locator(".q-title")).toHaveText("Queued (3)");
		const head = strip(page).locator(".q-head");
		if ((await head.getAttribute("aria-expanded")) !== "true")
			await head.click();
		const mine = row(page, "Run the billing tests next");
		await expect(mine.locator(".q-chip")).toHaveText("Next turn");
		await expect(
			row(page, "Pause refresh() changes").locator(".q-chip"),
		).toHaveText("Held");
		await expect(
			row(page, "Then rebase on main").locator(".q-chip"),
		).toHaveText("Waiting for idle");
		expect(await contrastFailures(page, ".q-strip *")).toEqual([]);

		await mine.getByRole("button", { name: /^Edit/ }).click();
		await strip(page)
			.getByRole("textbox", { name: "Edit message" })
			.fill("Run the billing and auth tests next");
		await strip(page)
			.getByRole("button", { name: "Save", exact: true })
			.click();
		await row(page, "Run the billing and auth tests next")
			.getByRole("button", { name: /^Remove:/ })
			.click();
		// A single click removes nothing: the confirm comes first.
		await expect(strip(page).locator(".q-title")).toHaveText("Queued (3)");
		await page
			.getByRole("button", { name: "Remove message", exact: true })
			.click();
		await expect(strip(page).locator(".q-title")).toHaveText("Queued (2)");

		await row(page, "Pause refresh() changes")
			.getByRole("button", { name: /^Send now/ })
			.click();
		await proveInSheet(page);
		await expect(row(page, "Pause refresh() changes")).toHaveCount(0);
		await expect(strip(page).locator(".q-title")).toHaveText("Queued (1)");
	});

	test("a message that is being sent now cannot be sent again", async ({
		page,
		request,
	}) => {
		await mockPost(request, "queue", {
			reset: true,
			agent: "codex@apparish",
			items: [{ body: "Stop and read this", state: "next-turn", steers: true }],
		});
		let posts = 0;
		page.on("request", (r) => {
			if (r.method() === "POST" && r.url().endsWith("/promote")) posts++;
		});
		await openAgent(page, request, "name=codex@apparish branch=feat/billing", {
			localhost: true,
		});
		const head = strip(page).locator(".q-head");
		if ((await head.getAttribute("aria-expanded")) !== "true")
			await head.click();
		const mine = row(page, "Stop and read this");
		const send = mine.getByRole("button", { name: /^Send now/ });
		await send.dblclick();
		await expect(mine.getByRole("status")).toHaveText("Sending now");
		await expect(mine.locator(".q-chip")).toHaveText(
			"Waiting for the next model call",
		);
		await expect(send).toHaveCount(0);
		await expect(mine.getByRole("button", { name: /^Remove:/ })).toBeEnabled();
		expect(posts).toBe(1);
	});

	test("an edit is saved once when the shortcut repeats", async ({
		page,
		request,
	}) => {
		await mockPost(request, "queue", {
			reset: true,
			agent: "codex@apparish",
			items: [{ body: "Fix the typo", state: "next-turn" }],
		});
		let posts = 0;
		await page.route("**/queue/*/edit", () => {
			posts++;
		});
		await page.addInitScript(() => {
			(window as { __pulsarE2E?: object }).__pulsarE2E = {};
		});
		await openAgent(page, request, "name=codex@apparish branch=feat/billing", {
			session: true,
		});
		const head = strip(page).locator(".q-head");
		if ((await head.getAttribute("aria-expanded")) !== "true")
			await head.click();
		await row(page, "Fix the typo")
			.getByRole("button", { name: /^Edit/ })
			.click();
		const field = strip(page).getByRole("textbox", { name: "Edit message" });
		await field.fill("Fix both typos");
		await field.press("ControlOrMeta+Enter");
		await expect.poll(() => posts).toBe(1);
		await field.press("ControlOrMeta+Enter");
		await page.waitForTimeout(300);
		expect(posts).toBe(1);
	});

	test("Undo puts a removed message back, or keeps its text", async ({
		page,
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
			page,
			request,
			"name=codex@apparish branch=feat/billing",
		);
		const open = async () => {
			await expect(strip(page).locator(".q-title")).toHaveText("Queued (1)");
			const head = strip(page).locator(".q-head");
			if ((await head.getAttribute("aria-expanded")) !== "true")
				await head.click();
		};
		const remove = async () => {
			await open();
			await row(page, body)
				.getByRole("button", { name: /^Remove:/ })
				.click();
			await page
				.getByRole("button", { name: "Remove message", exact: true })
				.click();
			const toast = await expectToast(page, "Message removed");
			await expect(strip(page)).toHaveCount(0);
			return toast.getByRole("button", { name: "Undo", exact: true });
		};

		// The same text, delivery mode and agent go out as a new message.
		const sent = page.waitForRequest(
			(r) => r.url().endsWith("/api/v1/send") && r.method() === "POST",
		);
		await (await remove()).click();
		expect((await sent).postDataJSON()).toMatchObject({
			ids: [id],
			body,
			priority: "fyi",
		});
		await expectToast(page, "Message is back in the queue");
		await open();
		await expect(row(page, body).locator(".q-prio")).toHaveText("Don't wake");

		// The send fails: the error is a sentence and the text is not lost.
		await page.route("**/api/v1/send", (route) =>
			route.fulfill({
				status: 409,
				json: { error: { code: "conflict", message: "boom at queue.ts:1" } },
			}),
		);
		await (await remove()).click();
		const failed = await expectToast(
			page,
			/^Couldn't put the message back in the queue\./,
		);
		await expect(failed).toContainText("The text is in the message field.");
		await expect(failed).not.toContainText("boom");
		await expect(page.locator(".composer-input").last()).toHaveValue(body);
		allow409(errors);
	});
});
