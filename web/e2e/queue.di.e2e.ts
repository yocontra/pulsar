import type { Page } from "@playwright/test";
import { expect, proveInSheet, test } from "./fixtures.ts";
import {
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
});
