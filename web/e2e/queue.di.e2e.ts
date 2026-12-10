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

/**
 * The queue strip above the composer (web/src/features/queue): messages
 * not yet in the agent's conversation, with state, age and Cancel / Send
 * now / Edit (web/mock/queue.ts).
 */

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

async function expand(page: Page) {
	const head = strip(page).locator(".q-head");
	await expect(head).toBeVisible();
	if ((await head.getAttribute("aria-expanded")) !== "true") await head.click();
	await expect(head).toHaveAttribute("aria-expanded", "true");
}

async function checkListing(page: Page) {
	await expect(strip(page).locator(".q-title")).toHaveText("Queued (3)");
	await expand(page);
	const mine = row(page, "Run the billing tests next");
	await expect(mine.locator(".q-from")).toHaveText("You");
	await expect(mine.locator(".q-chip")).toHaveText("Next turn");
	await expect(mine.locator(".q-age")).toHaveText("now");
	await expect(mine.getByRole("button", { name: /^Edit/ })).toBeEnabled();
	const other = row(page, "Pause refresh() changes");
	await expect(other.locator(".q-from")).toHaveText("apparish-auth");
	await expect(other.locator(".q-chip")).toHaveText("Held");
	const body = other.locator(".q-body");
	await body.locator("summary").click();
	await expect(body).toHaveAttribute("open", "");
	await expect(body.locator("span")).toHaveCSS("white-space", "pre-wrap");
	await body.locator("summary").click();
	await expect(other.getByRole("button", { name: /^Edit/ })).toHaveCount(0);
	const handed = row(page, "Then rebase on main");
	await expect(handed.locator(".q-chip")).toHaveText("Waiting for idle");
	await expect(handed.getByRole("button", { name: /^Cancel/ })).toBeDisabled();
	await expect(handed.locator(".q-tip").last()).toHaveAttribute(
		"title",
		/lands when the current turn ends/,
	);
	expect(await contrastFailures(page, ".q-strip *")).toEqual([]);
}

async function editAndCancelOwn(page: Page) {
	const mine = row(page, "Run the billing tests next");
	await mine.getByRole("button", { name: /^Edit/ }).click();
	const area = strip(page).getByRole("textbox", { name: "Edit message" });
	await area.fill("Run the billing and auth tests next");
	await strip(page).getByRole("button", { name: "Save", exact: true }).click();
	await expect(page.getByText("Message updated")).toBeVisible();
	await expect(row(page, "Run the billing and auth tests next")).toBeVisible();
	await row(page, "Run the billing and auth tests next")
		.getByRole("button", { name: /^Cancel/ })
		.click();
	await expect(page.getByText("Message withdrawn")).toBeVisible();
	await expect(row(page, "billing and auth")).toHaveCount(0);
	await expect(strip(page).locator(".q-title")).toHaveText("Queued (2)");
}

async function promoteOthers(page: Page) {
	await row(page, "Pause refresh() changes")
		.getByRole("button", { name: /^Send now/ })
		.click();
	await proveInSheet(page);
	await expect(page.getByText("Sent with urgent priority")).toBeVisible();
	await expect(row(page, "Pause refresh() changes")).toHaveCount(0);
	await expect(strip(page).locator(".q-title")).toHaveText("Queued (1)");
}

test.describe("queue strip", () => {
	test.afterEach(async ({ request }) => {
		await mockPost(request, "queue", { reset: true });
	});

	test("lists waiting messages; edit, cancel and send now", async ({
		page,
		request,
		context,
	}) => {
		const phone = isPhone();
		await seedQueue(page, request);
		const id = await agentId(
			request,
			"name=codex@apparish branch=feat/billing",
		);
		if (phone) {
			await resetPasskeys(request);
			await softAuthenticator(page);
			await page.goto(`${localhostBase()}/#/a/${encodeURIComponent(id)}`);
			await expect(strip(page).locator(".q-head")).toHaveAttribute(
				"aria-expanded",
				"false",
			);
			await expect(strip(page).locator(".q-peek")).toContainText("Next turn");
		} else {
			await setupPasskey(page, request, context);
			await page.goto(`${localhostBase()}/#/a/${encodeURIComponent(id)}`);
			await expect(page.locator(".session-header h1")).toHaveText(QUEUED_AGENT);
		}
		await checkListing(page);
		await editAndCancelOwn(page);
		await promoteOthers(page);
	});

	test("no strip when nothing waits", async ({ page, request }) => {
		test.skip(isPhone(), "desktop only");
		const id = await agentId(
			request,
			"name=codex@apparish branch=feat/billing",
		);
		await page.goto(`/#/a/${encodeURIComponent(id)}`);
		await expect(page.locator(".session-header h1")).toHaveText(QUEUED_AGENT);
		await expect(page.locator(".prompt textarea")).toBeVisible();
		await expect(page.getByTestId("queue-strip")).toHaveCount(0);
	});
});
