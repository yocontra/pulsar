import type { Page } from "@playwright/test";
import type { HostedReport } from "../../src/hosted/wire.ts";
import { expect, localhostBase, ready, test } from "./fixtures.ts";
import { isPhone, setupPasskey } from "./helpers.ts";

const report: HostedReport = JSON.parse(
	`{"machines":[{"machineId":"remote","name":"Remote","state":"reachable"},{"machineId":"alternate","name":"Second Mac","state":"reachable"},{"machineId":"offline","name":"Unavailable Mac","state":"offline"}],"providers":[{"machineId":"remote","provider":"copilot","state":"ready","observedAt":123,"detail":null},{"machineId":"alternate","provider":"copilot","state":"ready","observedAt":123,"detail":null},{"machineId":"remote","provider":"codex","state":"stale","observedAt":120,"detail":"read-failed"},{"machineId":"remote","provider":"cursor","state":"ready","nextCursor":"opaque+/=","detail":null,"observedAt":123}],"tasks":[{"provider":"copilot","id":"task-1","title":"One hosted task","status":"Queued","context":"example/repo","url":"https://github.com/example/repo/pull/1/agent-sessions/task-1","updatedAt":123,"sources":[{"machineId":"remote","state":"reachable"},{"machineId":"alternate","state":"reachable"},{"machineId":"offline","state":"offline"}]},{"provider":"cursor","id":"bc-123","title":"Cursor background task","context":"example/repo","status":"ACTIVE","url":null,"updatedAt":null,"sources":[{"machineId":"remote","state":"reachable"}]}]}`,
);

async function hostedFixture(page: Page) {
	let [fail, cursorStatus] = [false, "RUNNING"];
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
		(r) =>
			r.request().method() === "GET"
				? r.fulfill({ status: fail ? 503 : 200, json: fail ? {} : report })
				: r.fallback(),
	);
	await page.route("**/api/v1/hosted/copilot/tasks/task-1?*", (r) => {
		const m = new URL(r.request().url()).searchParams.get("machine");
		return r.fulfill({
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
	await page.route("**/api/v1/hosted/cursor/tasks/bc-123?*", (r) =>
		r.fulfill({
			json: {
				state: "ready",
				provider: "cursor",
				id: "bc-123",
				machineId: "remote",
				detail: {
					kind: "task",
					task: {
						...report.tasks[1],
						status: cursorStatus,
						canFollowUp: cursorStatus === "FINISHED",
					},
				},
			},
		}),
	);
	return {
		cursorStatus: (s: string) => {
			cursorStatus = s;
		},
		failRefresh: (v: boolean) => {
			fail = v;
		},
	};
}

test("hosted tasks support pagination, details, passkey recovery, and phone offline refresh", async ({
	page,
	request,
	context,
	errors,
}) => {
	const fixture = await hostedFixture(page);
	if (isPhone()) {
		await ready(page);
		await page.getByRole("button", { name: "Hosted", exact: true }).click();
		const copilot = page.getByRole("region", { name: "GitHub Copilot" });
		await copilot
			.getByText("One hosted task")
			.locator("xpath=ancestor::summary")
			.press("Enter");
		await expect(copilot.getByText("Unavailable Mac · Offline")).toBeVisible();
		fixture.failRefresh(true);
		await page.getByRole("button", { name: "Refresh", exact: true }).click();
		await expect(
			page.getByText(/These are saved tasks\. Actions are\s+paused/),
		).toBeVisible();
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
		return;
	}

	await page.route("**/api/v1/hosted/cursor/older?*", async (r) => {
		const q = new URL(r.request().url()).searchParams;
		expect([q.get("machine"), q.get("cursor")]).toEqual([
			"remote",
			"opaque+/=",
		]);
		await r.fulfill({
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
	await setupPasskey(page, request, context);
	await page.getByRole("button", { name: "Hosted", exact: true }).click();
	await expect(page).toHaveURL(/#\/hosted$/);
	const cursor = page.getByRole("region", { name: "Cursor Cloud" });
	await cursor
		.getByRole("button", { name: "Load older tasks from Remote" })
		.click();
	await expect(cursor.getByText("Earlier experiment")).toBeVisible();
	await expect(cursor.getByText("Duplicate")).toHaveCount(0);

	const copilot = page.getByRole("region", { name: "GitHub Copilot" });
	await copilot
		.getByText("One hosted task")
		.locator("xpath=ancestor::summary")
		.press("Enter");
	await copilot.getByRole("button", { name: "Load provider details" }).click();
	await expect(
		copilot.getByRole("region", { name: "Provider output" }),
	).toHaveText("Provider task output");
	fixture.cursorStatus("FINISHED");
	await cursor.getByText("Cursor background task").click();
	await cursor.getByRole("button", { name: "Load provider details" }).click();
	await expect(cursor.getByText("Follow up", { exact: true })).toBeVisible();

	const intents: { action: string }[] = [];
	await page.route("**/api/v1/hosted", async (r) => {
		if (r.request().method() !== "POST") return r.fallback();
		const payload = r.request().postDataJSON();
		intents.push(payload.params);
		expect(
			(
				await r.fetch({
					url: `${localhostBase()}/api/v1/__mock/acting`,
					postData: JSON.stringify({ ...payload, op: "hosted.write" }),
				})
			).ok(),
		).toBe(true);
		if (payload.params.action === "create") return r.abort();
		await r.fulfill({ json: { state: "accepted", id: "task-recovered" } });
	});
	await copilot.getByText("New hosted task", { exact: true }).click();
	await copilot.getByLabel("Run from machine").selectOption("remote");
	await copilot.getByLabel("GitHub repository").fill("example/repo");
	await copilot
		.getByLabel("Prompt", { exact: true })
		.fill("Private task prompt");
	await copilot.getByRole("button", { name: "Start task" }).click();
	await expect(
		page.getByText("Recent requests", { exact: true }),
	).toBeVisible();
	await page.reload();
	await page.getByText("Recent requests", { exact: true }).click();
	await expect(page.getByText("Status unknown")).toBeVisible();
	await page.getByRole("button", { name: "Check request status" }).click();
	await expect(page.getByText("Task accepted", { exact: true })).toBeVisible();
	expect(intents.map((i) => i.action)).toEqual(["create", "receipt"]);
	expect(
		await page.evaluate(() => localStorage.getItem("pulsar:hosted-requests")),
	).not.toContain("Private task prompt");
	const aborted = errors.indexOf("Failed to load resource: net::ERR_FAILED");
	if (aborted >= 0) errors.splice(aborted, 1);
});

test("older hosted tasks stay listed as last known, and a refresh keeps the follow-up form open", async ({
	page,
}) => {
	const fixture = await hostedFixture(page);
	const cursorTask = report.tasks[1]!;
	const live: HostedReport = structuredClone(report);
	await page.route(
		(u) => u.pathname === "/api/v1/hosted",
		(r) => r.fulfill({ json: live }),
	);
	await page.route("**/api/v1/hosted/cursor/older?*", (r) =>
		r.fulfill({
			json: {
				state: "ready",
				tasks: [
					{
						id: "bc-older",
						title: "Earlier experiment",
						status: "RUNNING",
						url: null,
						context: null,
						updatedAt: 1,
					},
				],
			},
		}),
	);
	fixture.cursorStatus("FINISHED");
	await ready(page);
	await page.getByRole("button", { name: "Hosted", exact: true }).click();
	const cursor = page.getByRole("region", { name: "Cursor Cloud" });
	await cursor
		.getByRole("button", { name: "Load older tasks from Remote" })
		.click();
	const row = (title: string) =>
		cursor.getByRole("listitem").filter({ hasText: title }).first();
	await expect(row("Earlier experiment")).toBeVisible();
	await expect(row("Earlier experiment")).not.toContainText("Last known");

	// A new task pushes the last recent one off the provider's first page.
	live.tasks = [
		...report.tasks.filter((t) => t !== cursorTask),
		{ ...cursorTask, id: "bc-new", title: "Brand new task" },
	];
	const refresh = page.getByRole("button", { name: "Refresh", exact: true });
	await refresh.click();
	await expect(row("Brand new task")).toBeVisible();
	await expect(row("Cursor background task")).toBeVisible();
	await expect(row("Cursor background task")).toContainText("Last known");
	await expect(row("Earlier experiment")).toContainText("Last known");
	await expect(row("Brand new task")).not.toContainText("Last known");

	// The form stays usable while the details load again.
	await cursor.getByText("Cursor background task").click();
	await cursor.getByRole("button", { name: "Load provider details" }).click();
	await cursor.getByText("Follow up", { exact: true }).click();
	const prompt = row("Cursor background task").getByLabel("Prompt", {
		exact: true,
	});
	await prompt.fill("Keep");
	let release = () => {};
	const held = new Promise<void>((resolve) => {
		release = resolve;
	});
	await page.route("**/api/v1/hosted/cursor/tasks/bc-123?*", async (r) => {
		await held;
		await r.fallback();
	});
	const again = page.waitForRequest("**/api/v1/hosted/cursor/tasks/bc-123?*");
	await refresh.click();
	await again;
	await expect(
		row("Cursor background task").getByRole("button", { name: "Loading…" }),
	).toBeVisible();
	await expect(prompt).toBeEnabled();
	release();
	await expect(prompt).toHaveValue("Keep");
});
