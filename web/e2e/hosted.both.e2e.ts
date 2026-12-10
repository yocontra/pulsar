import type { Page } from "@playwright/test";
import type { HostedReport } from "../../src/hosted/wire.ts";
import { expect, localhostBase, ready, test } from "./fixtures.ts";
import { isPhone, setupPasskey } from "./helpers.ts";

const report: HostedReport = {
	machines: [
		{ machineId: "remote", name: "Remote", state: "reachable" },
		{ machineId: "alternate", name: "Second Mac", state: "reachable" },
		{ machineId: "offline", name: "Unavailable Mac", state: "offline" },
	],
	providers: [
		{
			machineId: "remote",
			provider: "copilot",
			state: "ready",
			observedAt: 123,
			detail: null,
		},
		{
			machineId: "alternate",
			provider: "copilot",
			state: "ready",
			observedAt: 123,
			detail: null,
		},
		{
			machineId: "remote",
			provider: "codex",
			state: "stale",
			observedAt: 120,
			detail: "read-failed",
		},
		{
			machineId: "remote",
			provider: "cursor",
			state: "ready",
			nextCursor: "opaque+/=",
			detail: null,
			observedAt: 123,
		},
	],
	tasks: [
		{
			provider: "copilot",
			id: "task-1",
			title: "One hosted task",
			status: "Queued",
			context: "example/repo",
			url: "https://github.com/example/repo/pull/1/agent-sessions/task-1",
			updatedAt: 123,
			sources: [
				{ machineId: "remote", state: "reachable" },
				{ machineId: "alternate", state: "reachable" },
				{ machineId: "offline", state: "offline" },
			],
		},
		{
			provider: "cursor",
			id: "bc-123",
			title: "Cursor background task",
			context: "example/repo",
			status: "ACTIVE",
			url: null,
			updatedAt: null,
			sources: [{ machineId: "remote", state: "reachable" }],
		},
	],
};

async function hostedFixture(page: Page) {
	let fail = false;
	let details = 0;
	let forced = 0;
	await page.route("**/api/v1/hello", async (route) => {
		const response = await route.fetch();
		const hello = await response.json();
		await route.fulfill({
			response,
			json: { ...hello, features: [...hello.features, "hosted"] },
		});
	});
	await page.route(
		(url) => url.pathname === "/api/v1/hosted",
		async (route) => {
			if (new URL(route.request().url()).searchParams.get("refresh") === "1")
				forced++;
			if (route.request().method() === "GET")
				await route.fulfill({
					status: fail ? 503 : 200,
					json: fail ? {} : report,
				});
			else await route.fallback();
		},
	);
	await page.route("**/api/v1/hosted/copilot/tasks/task-1?*", async (route) => {
		const machineId = new URL(route.request().url()).searchParams.get(
			"machine",
		);
		details++;
		expect(["remote", "alternate"]).toContain(machineId);
		await route.fulfill({
			json: {
				provider: "copilot",
				id: "task-1",
				machineId,
				...(machineId === "remote"
					? {
							state: "ready",
							detail: { kind: "text", text: "Provider task output" },
						}
					: { state: "unavailable", reason: "read-failed" }),
			},
		});
	});
	let cursorStatus = "RUNNING";
	await page.route("**/api/v1/hosted/cursor/tasks/bc-123?*", async (route) => {
		await route.fulfill({
			json: {
				state: "ready",
				provider: "cursor",
				id: "bc-123",
				machineId: "remote",
				detail: {
					kind: "task",
					task: {
						...report.tasks.find((task) => task.id === "bc-123"),
						status: cursorStatus,
						canFollowUp: cursorStatus === "FINISHED",
					},
				},
			},
		});
	});
	return {
		cursorStatus: (status: string) => {
			cursorStatus = status;
		},
		failRefresh: (value: boolean) => {
			fail = value;
		},
		detailsRead: () => details,
		forcedRefreshes: () => forced,
	};
}

async function openHosted(page: Page) {
	await page.getByRole("button", { name: "Hosted agents" }).click();
	await expect(page).toHaveURL(/#\/hosted$/);
}

async function inspectHosted(page: Page) {
	const search = page.getByRole("searchbox", { name: "Search hosted tasks" });
	await search.fill("missing");
	await expect(
		page.getByText("No tasks match your search.").first(),
	).toBeVisible();
	await search.fill("example/repo");
	const copilot = page.getByRole("region", { name: "GitHub Copilot" });
	await copilot
		.getByText("One hosted task")
		.locator("xpath=ancestor::summary")
		.press("Enter");
	await expect(
		copilot.getByRole("link", { name: "Open in GitHub Copilot" }),
	).toHaveAttribute("href", report.tasks[0]?.url ?? "");
	await expect(copilot.getByText("Unavailable Mac · Offline")).toBeVisible();
	await copilot.getByRole("button", { name: "Load provider details" }).click();
	await expect(
		copilot.getByRole("region", { name: "Provider output" }),
	).toHaveText("Provider task output");
	const source = copilot.getByLabel("Details from");
	await source.selectOption("alternate");
	await expect(
		copilot.getByRole("region", { name: "Provider output" }),
	).toBeHidden();
	await copilot.getByRole("button", { name: "Load provider details" }).click();
	await expect(
		copilot.getByText("Could not load provider details.", { exact: false }),
	).toBeVisible();
	await expect(copilot.getByText("Unavailable Mac · Offline")).toBeVisible();
	await source.selectOption("remote");
	await copilot.getByRole("button", { name: "Load provider details" }).click();
	await expect(
		copilot.getByRole("region", { name: "Provider output" }),
	).toBeVisible();

	const filter = page.getByLabel("Filter by provider");
	await filter.selectOption("codex");
	await expect(copilot).toBeHidden();
	const codex = page.getByRole("region", { name: "Codex Cloud" });
	await codex.getByText("Connections", { exact: true }).click();
	await expect(codex.getByText("Showing last available results")).toBeVisible();
	await expect(codex.getByText("Machine offline")).toBeVisible();
	await filter.selectOption("all");
	await expect(
		copilot.getByRole("region", { name: "Provider output" }),
	).toBeVisible();
}

test("older tasks use the original source and appear in search", async ({
	page,
}) => {
	test.skip(isPhone(), "desktop only");
	await hostedFixture(page);
	await page.route("**/api/v1/hosted/cursor/older?*", async (route) => {
		const query = new URL(route.request().url()).searchParams;
		expect(query.get("machine")).toBe("remote");
		expect(query.get("cursor")).toBe("opaque+/=");
		await route.fulfill({
			json: {
				state: "ready",
				tasks: [
					{
						id: "bc-123",
						title: "Duplicate",
						status: "ACTIVE",
						url: null,
						context: null,
						updatedAt: 1,
					},
					{
						id: "bc-older",
						title: "Earlier experiment",
						status: "ARCHIVED",
						url: null,
						context: null,
						updatedAt: 1,
					},
				],
			},
		});
	});
	await page.goto(`${localhostBase()}/`);
	await openHosted(page);
	const cursor = page.getByRole("region", { name: "Cursor Cloud" });
	await cursor
		.getByRole("button", { name: "Load older tasks from Remote" })
		.click();
	await expect(cursor.getByText("Earlier experiment")).toBeVisible();
	await expect(cursor.getByText("Duplicate")).toHaveCount(0);
	await expect(
		cursor.getByRole("button", { name: "Load older tasks from Remote" }),
	).toHaveCount(0);
	await page
		.getByRole("searchbox", { name: "Search hosted tasks" })
		.fill("bc-older");
	await expect(cursor.getByText("Earlier experiment")).toBeVisible();
	await expect(cursor.getByText("Cursor background task")).toBeHidden();
});

test("hosted tasks show every observer and remote writes prove their exact target", async ({
	page,
	request,
	context,
}) => {
	test.skip(isPhone(), "desktop only");
	const fixture = await hostedFixture(page);
	await setupPasskey(page, request, context);
	await openHosted(page);
	await inspectHosted(page);
	await page.getByRole("searchbox", { name: "Search hosted tasks" }).fill("");
	const cursor = page.getByRole("region", { name: "Cursor Cloud" });
	await cursor.getByText("Cursor background task").click();
	await expect(cursor.getByText("Follow up", { exact: true })).toBeHidden();
	await cursor.getByRole("button", { name: "Load provider details" }).click();
	await expect(
		cursor.getByText(
			"Follow-up is available after an active task’s current run finishes.",
		),
	).toBeVisible();
	fixture.cursorStatus("FINISHED");
	await cursor.getByRole("button", { name: "Load provider details" }).click();
	await expect(cursor.getByText("Follow up", { exact: true })).toBeVisible();
	await page.getByLabel("Filter by provider").selectOption("copilot");
	const intents: unknown[] = [];
	await page.route("**/api/v1/hosted", async (route) => {
		if (route.request().method() !== "POST") return route.fallback();
		const payload = route.request().postDataJSON();
		intents.push(payload.params);
		const first = payload.params.action === "create";
		expect(payload).toMatchObject({
			machine: "remote",
			params: first
				? {
						provider: "copilot",
						action: "create",
						repo: "example/repo",
						prompt: "Synthetic task",
					}
				: { action: "receipt", nonce: expect.any(String) },
			assertion: expect.any(Object),
		});
		const verified = await route.fetch({
			url: `${localhostBase()}/api/v1/__mock/acting`,
			postData: JSON.stringify({ ...payload, op: "hosted.write" }),
		});
		expect(verified.ok()).toBe(true);
		await route.fulfill({
			json:
				intents.length === 1
					? { state: "unknown" }
					: intents.length === 2
						? { state: "not-found" }
						: { state: "accepted", id: "task-2" },
		});
	});
	const copilot = page.getByRole("region", { name: "GitHub Copilot" });
	await copilot.getByText("New hosted task", { exact: true }).click();
	await copilot.getByLabel("Run from machine").selectOption("remote");
	await copilot.getByLabel("GitHub repository").fill("example/repo");
	await copilot.getByLabel("Prompt", { exact: true }).fill("Synthetic task");
	await copilot.getByRole("button", { name: "Start task" }).click();
	await expect(
		copilot.getByText("The provider may have accepted", { exact: false }),
	).toBeVisible();
	await copilot.getByRole("button", { name: "Check receipt" }).click();
	await expect(
		copilot.getByText("No receipt exists", { exact: false }),
	).toBeVisible();
	await copilot
		.getByRole("button", { name: "Submit again on same machine" })
		.click();
	await expect(copilot.getByText("Task accepted · task-2.")).toBeVisible();
	expect(intents).toEqual([
		expect.objectContaining({ action: "create", nonce: expect.any(String) }),
		{ action: "receipt", nonce: (intents[0] as { nonce: string }).nonce },
		intents[0],
	]);
});

test("a hosted request with a lost response can be checked after reload", async ({
	page,
	request,
	context,
	errors,
}) => {
	test.skip(isPhone(), "desktop only");
	await hostedFixture(page);
	await setupPasskey(page, request, context);
	await openHosted(page);
	const intents: { action: string; nonce: string }[] = [];
	await page.route("**/api/v1/hosted", async (route) => {
		if (route.request().method() !== "POST") return route.fallback();
		const payload = route.request().postDataJSON();
		intents.push(payload.params);
		expect(payload).toMatchObject({
			machine: "remote",
			assertion: expect.any(Object),
		});
		const verified = await route.fetch({
			url: `${localhostBase()}/api/v1/__mock/acting`,
			postData: JSON.stringify({ ...payload, op: "hosted.write" }),
		});
		expect(verified.ok()).toBe(true);
		if (payload.params.action === "create") return route.abort();
		await route.fulfill({ json: { state: "accepted", id: "task-recovered" } });
	});
	await page.getByLabel("Filter by provider").selectOption("copilot");
	const copilot = page.getByRole("region", { name: "GitHub Copilot" });
	await copilot.getByText("New hosted task", { exact: true }).click();
	await copilot.getByLabel("Run from machine").selectOption("remote");
	await copilot.getByLabel("GitHub repository").fill("example/repo");
	await copilot
		.getByLabel("Prompt", { exact: true })
		.fill("Private task prompt");
	await copilot.getByRole("button", { name: "Start task" }).click();
	await expect(copilot.getByText(/^offline \(0\)$/i)).toBeVisible();
	await page.reload();
	await page.getByText("Recent requests", { exact: true }).click();
	await expect(page.getByText("Outcome unknown")).toBeVisible();
	await page.getByRole("button", { name: "Check request receipt" }).click();
	await expect(page.getByText("Task accepted · task-recovered")).toBeVisible();
	expect(intents.map(({ action, nonce }) => [action, nonce])).toEqual([
		["create", expect.any(String)],
		["receipt", intents[0]!.nonce],
	]);
	expect(
		await page.evaluate(() => localStorage.getItem("pulsar:hosted-requests")),
	).not.toContain("Private task prompt");
	const aborted = errors.indexOf("Failed to load resource: net::ERR_FAILED");
	if (aborted >= 0) errors.splice(aborted, 1);
});

test("hosted tasks show offline observers and stale provider results on a phone", async ({
	page,
	errors,
}) => {
	test.skip(!isPhone(), "phone only");
	const fixture = await hostedFixture(page);
	await ready(page);
	await openHosted(page);
	await inspectHosted(page);
	await expect.poll(fixture.detailsRead).toBe(3);
	fixture.failRefresh(true);
	const failed = page.waitForResponse((response) =>
		response.url().endsWith("/api/v1/hosted?refresh=1"),
	);
	await page.getByRole("button", { name: "Refresh", exact: true }).click();
	expect((await failed).status()).toBe(503);
	await expect(
		page.getByText("Could not refresh hosted agents.", { exact: false }),
	).toBeVisible();
	await expect(page.getByText("One hosted task")).toBeVisible();
	await expect(
		page
			.getByRole("region", { name: "GitHub Copilot" })
			.getByText("New hosted task", { exact: true }),
	).toBeHidden();
	fixture.failRefresh(false);
	await page.getByRole("button", { name: "Refresh", exact: true }).click();
	await expect(
		page
			.getByRole("region", { name: "GitHub Copilot" })
			.getByText("New hosted task", { exact: true }),
	).toBeVisible();
	expect(fixture.forcedRefreshes()).toBe(2);
	const overflow = await page
		.getByTestId("hosted")
		.evaluate((element) => element.scrollWidth - element.clientWidth);
	expect(overflow).toBeLessThanOrEqual(1);
	const injected503 = errors.findIndex((error) =>
		/^Failed to load resource:.*\b503\b/.test(error),
	);
	if (injected503 >= 0) errors.splice(injected503, 1);
});
