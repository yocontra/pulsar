import type { APIRequestContext, Page } from "@playwright/test";
import {
	agentId,
	expect,
	localhostBase,
	proveInSheet,
	resetPasskeys,
	test,
} from "./fixtures.ts";
import { isPhone, mockPost, setupPasskey } from "./helpers.ts";
import { softAuthenticator } from "./soft-webauthn.ts";
import { contrastFailures } from "./ui-audit.ts";

const QUEUED_AGENT = "codex@apparish";
const strip = (page: Page) => page.getByTestId("queue-strip");
const row = (page: Page, text: string) =>
	strip(page).locator(".q-row", { hasText: text });

async function seedQueue(page: Page, request: APIRequestContext) {
	const createdAt = Date.now();
	await page.clock.setFixedTime(createdAt);
	await mockPost(request, "queue", {
		reset: true,
		agent: QUEUED_AGENT,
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
}

test.describe("queue strip", () => {
	test.afterEach(({ request }) => mockPost(request, "queue", { reset: true }));

	test("lists waiting messages; edit, cancel and send now", async ({
		page,
		request,
		context,
	}) => {
		await seedQueue(page, request);
		const id = await agentId(
			request,
			"name=codex@apparish branch=feat/billing",
		);
		if (isPhone()) {
			await resetPasskeys(request);
			await softAuthenticator(page);
			await page.goto(`${localhostBase()}/#/a/${encodeURIComponent(id)}`);
			await expect(strip(page).locator(".q-head")).toHaveAttribute(
				"aria-expanded",
				"false",
			);
		} else {
			await setupPasskey(page, request, context);
			await page.goto(`${localhostBase()}/#/a/${encodeURIComponent(id)}`);
			await expect(page.locator(".session-header h1")).toHaveText(QUEUED_AGENT);
		}

		await expect(strip(page).locator(".q-title")).toHaveText("Queued (3)");
		const head = strip(page).locator(".q-head");
		if ((await head.getAttribute("aria-expanded")) !== "true")
			await head.click();
		const mine = row(page, "Run the billing tests next");
		await expect(mine.locator(".q-from")).toHaveText("You");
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
		await expect(
			row(page, "Run the billing and auth tests next"),
		).toBeVisible();
		await row(page, "Run the billing and auth tests next")
			.getByRole("button", { name: /^Cancel/ })
			.click();
		await expect(row(page, "billing and auth")).toHaveCount(0);
		await expect(strip(page).locator(".q-title")).toHaveText("Queued (2)");

		await row(page, "Pause refresh() changes")
			.getByRole("button", { name: /^Send now/ })
			.click();
		await proveInSheet(page);
		await expect(row(page, "Pause refresh() changes")).toHaveCount(0);
		await expect(strip(page).locator(".q-title")).toHaveText("Queued (1)");
	});

	test("no strip when nothing waits", async ({ page, request }) => {
		test.skip(isPhone(), "desktop only");
		const id = await agentId(
			request,
			"name=codex@apparish branch=feat/billing",
		);
		await page.goto(`/#/a/${encodeURIComponent(id)}`);
		await expect(page.locator(".prompt textarea")).toBeVisible();
		await expect(page.getByTestId("queue-strip")).toHaveCount(0);
	});
});
