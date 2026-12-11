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
	let cursorStatus = "RUNNING";
	await page.route("**/api/v1/hello", async (route) => {
		const res = await route.fetch();
		const hello = await res.json();
		await route.fulfill({
			response: res,
			json: { ...hello, features: [...hello.features, "hosted"] },
		});
	});
	await page.route(
		(u) => u.pathname === "/api/v1/hosted",
		async (route) => {
			if (route.request().method() === "GET")
				await route.fulfill({
					status: fail ? 503 : 200,
					json: fail ? {} : report,
				});
			else await route.fallback();
		},
	);
	await page.route("**/api/v1/hosted/copilot/tasks/task-1?*", async (route) => {
		const m = new URL(route.request().url()).searchParams.get("machine");
		await route.fulfill({
			json: {
				provider: "copilot",
				id: "task-1",
				machineId: m,
				...(m === "remote"
					? {
							state: "ready",
							detail: { kind: "text", text: "Provider task output" },
						}
					: { state: "unavailable", reason: "read-failed" }),
			},
		});
	});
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
						...report.tasks.find((t) => t.id === "bc-123"),
						status: cursorStatus,
						canFollowUp: cursorStatus === "FINISHED",
					},
				},
			},
		});
	});
	return {
		cursorStatus: (s: string) => {
			cursorStatus = s;
		},
		failRefresh: (v: boolean) => {
			fail = v;
		},
	};
}

async function openHosted(page: Page) {
	await page.getByRole("button", { name: "Hosted agents" }).click();
	await expect(page).toHaveURL(/#\/hosted$/);
}

test("older tasks use the original source and appear in search", async ({
	page,
}) => {
	test.skip(isPhone(), "desktop only");
	await hostedFixture(page);
	await page.route("**/api/v1/hosted/cursor/older?*", async (route) => {
		const q = new URL(route.request().url()).searchParams;
		expect([q.get("machine"), q.get("cursor")]).toEqual([
			"remote",
			"opaque+/=",
		]);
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
	await page
		.getByRole("searchbox", { name: "Search hosted tasks" })
		.fill("bc-older");
	await expect(cursor.getByText("Earlier experiment")).toBeVisible();
});

test("observers, details, remote write passkey check, and lost-response recovery", async ({
	page,
	request,
	context,
	errors,
}) => {
	test.skip(isPhone(), "desktop only");
	const fixture = await hostedFixture(page);
	await setupPasskey(page, request, context);
	await openHosted(page);
	const copilot = page.getByRole("region", { name: "GitHub Copilot" });
	await copilot
		.getByText("One hosted task")
		.locator("xpath=ancestor::summary")
		.press("Enter");
	await copilot.getByRole("button", { name: "Load provider details" }).click();
	await expect(
		copilot.getByRole("region", { name: "Provider output" }),
	).toHaveText("Provider task output");
	await copilot.getByLabel("Details from").selectOption("alternate");
	await copilot.getByRole("button", { name: "Load provider details" }).click();
	await expect(
		copilot.getByText("Could not load provider details."),
	).toBeVisible();

	fixture.cursorStatus("FINISHED");
	const cursor = page.getByRole("region", { name: "Cursor Cloud" });
	await cursor.getByText("Cursor background task").click();
	await cursor.getByRole("button", { name: "Load provider details" }).click();
	await expect(cursor.getByText("Follow up", { exact: true })).toBeVisible();

	const intents: { action: string; nonce: string }[] = [];
	await page.route("**/api/v1/hosted", async (route) => {
		if (route.request().method() !== "POST") return route.fallback();
		const payload = route.request().postDataJSON();
		intents.push(payload.params);
		const verified = await route.fetch({
			url: `${localhostBase()}/api/v1/__mock/acting`,
			postData: JSON.stringify({ ...payload, op: "hosted.write" }),
		});
		expect(verified.ok()).toBe(true);
		if (payload.params.action === "create") return route.abort();
		await route.fulfill({ json: { state: "accepted", id: "task-recovered" } });
	});
	await page.getByLabel("Filter by provider").selectOption("copilot");
	await copilot.getByText("New hosted task", { exact: true }).click();
	await copilot.getByLabel("Run from machine").selectOption("remote");
	await copilot.getByLabel("GitHub repository").fill("example/repo");
	await copilot
		.getByLabel("Prompt", { exact: true })
		.fill("Private task prompt");
	await copilot.getByRole("button", { name: "Start task" }).click();
	await page.reload();
	await page.getByText("Recent requests", { exact: true }).click();
	await expect(page.getByText("Outcome unknown")).toBeVisible();
	await page.getByRole("button", { name: "Check request receipt" }).click();
	await expect(page.getByText("Task accepted · task-recovered")).toBeVisible();
	expect(intents.map((i) => i.action)).toEqual(["create", "receipt"]);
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
	const copilot = page.getByRole("region", { name: "GitHub Copilot" });
	await copilot
		.getByText("One hosted task")
		.locator("xpath=ancestor::summary")
		.press("Enter");
	await expect(copilot.getByText("Unavailable Mac · Offline")).toBeVisible();
	fixture.failRefresh(true);
	await page.getByRole("button", { name: "Refresh", exact: true }).click();
	await expect(
		page.getByText("Could not refresh hosted agents."),
	).toBeVisible();
	await expect(page.getByText("One hosted task")).toBeVisible();
	fixture.failRefresh(false);
	await page.getByRole("button", { name: "Refresh", exact: true }).click();
	await expect(
		copilot.getByText("New hosted task", { exact: true }),
	).toBeVisible();
	expect(
		await page
			.getByTestId("hosted")
			.evaluate((el) => el.scrollWidth - el.clientWidth),
	).toBeLessThanOrEqual(1);
	const idx = errors.findIndex((e) =>
		/^Failed to load resource:.*\b503\b/.test(e),
	);
	if (idx >= 0) errors.splice(idx, 1);
});
