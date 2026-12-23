import { agentId, expect, ready, test } from "./fixtures.ts";
import { isPhone, topPage } from "./helpers.ts";

test("Inbox combines updates and decisions without marking either read", async ({
	page,
}) => {
	const writes: string[] = [];
	page.on("request", (request) => {
		if (
			request.method() === "POST" &&
			/catch-up\/read|approvals\//.test(request.url())
		)
			writes.push(request.url());
	});
	await page.route("**/api/v1/catch-up", (r) =>
		r.fulfill({
			json: {
				requests: [],
				items: [],
				coverage: { recovering: 0, unavailable: ["studio"] },
			},
		}),
	);
	await ready(page);
	if (isPhone()) {
		await expect(page.getByTestId("tab-usage")).toHaveCount(0);
		await page.getByTestId("tab-needs").click();
	} else
		await page
			.getByRole("navigation", { name: "Main", exact: true })
			.getByRole("button", { name: /Inbox/ })
			.click();
	await expect(page).toHaveURL(/#\/needs$/);
	await expect(
		page.locator(isPhone() ? ".p-attn" : ".d-card-row.attn").first(),
	).toBeVisible();
	await page.getByRole("tab", { name: "Updates", exact: true }).click();
	await expect(
		page.getByText("Some conversation history is unavailable on studio."),
	).toBeVisible();
	await page.getByRole("tab", { name: /^Requests/ }).click();
	await expect(
		page.locator(isPhone() ? ".p-attn" : ".d-card-row.attn").first(),
	).toBeVisible();
	expect(writes).toEqual([]);
});
test("a group's Tasks opens its linked list without loading automations", async ({
	page,
}) => {
	const requests: string[] = [];
	page.on("request", (r) => {
		if (/api\/v1\/(schedules|workflows)/.test(r.url())) requests.push(r.url());
	});
	await page.goto("/#/rooms/swarm-auth-migration");
	const scope = isPhone()
		? topPage(page)
		: page.getByRole("main", { name: "Groups" });
	await scope.getByRole("button", { name: "Tasks", exact: true }).click();
	await expect(
		page.locator('[data-lane-slug="auth-rollout"]').first(),
	).toBeVisible();
	expect(requests).toEqual([]);
	await page.getByRole("button", { name: "Open group" }).click();
	await expect(page).toHaveURL(/#\/rooms\/swarm-auth-migration$/);
});

test("selected agents can start a member discussion without sending their private draft", async ({
	page,
	request,
}) => {
	const ids = await Promise.all(
		["apparish-auth", "codex@apparish"].map((name) =>
			agentId(request, `name=${name}`),
		),
	);
	const writes: string[] = [];
	page.on("request", (r) => {
		if (r.method() === "POST" && /api\/v1\/(rooms|send)/.test(r.url()))
			writes.push(r.url());
	});
	await page.goto(`/#/ids?ids=${ids.map(encodeURIComponent).join(",")}`);
	await page.getByRole("button", { name: "Start group", exact: true }).click();
	await expect(page.getByLabel("Audience and notifications")).toHaveValue(
		"room",
	);
	await expect(page.locator(".rooms-pick-chip[aria-pressed=true]")).toHaveCount(
		2,
	);
	await page
		.getByRole("button", { name: "Cancel", exact: true })
		.last()
		.click();
	expect(writes).toEqual([]);
});
test("Repeat prepares a schedule without running the workflow", async ({
	page,
}) => {
	const posts: string[] = [];
	page.on("request", (r) => {
		if (r.method() === "POST" && /api\/v1\/(schedules|workflows)/.test(r.url()))
			posts.push(r.url());
	});
	await page.goto("/#/flightdeck?tab=workflows");
	await page
		.locator('[data-workflow-name="release-check"]')
		.getByRole("button", { name: /Repeat/ })
		.click();
	await expect(page.getByLabel("Send to")).toHaveValue(
		"workflow:release-check",
	);
	expect(posts).toEqual([]);
});
