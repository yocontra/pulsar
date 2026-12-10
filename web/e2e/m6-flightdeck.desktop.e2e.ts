import { mkdirSync } from "node:fs";
import type { APIRequestContext, Page } from "@playwright/test";
import {
	expect,
	localhostBase,
	proveInSheet,
	test,
	withPasskey,
} from "./fixtures.ts";
import { contrastFailures, untitledIconControls } from "./ui-audit.ts";

const SHOTS =
	"/Users/contra/.gemini/antigravity-cli/brain/d11f3f3e-9472-437f-8445-59c8b80b98bf/scratch/m6-shots";
const H = { "X-Pulsar": "1" };

async function mockPost(
	request: APIRequestContext,
	path: string,
	body: object,
) {
	const res = await request.post(`/api/v1/__mock/${path}`, {
		headers: H,
		data: body,
	});
	expect(res.ok()).toBe(true);
}

async function shot(page: Page, name: string, scheme: "light" | "dark") {
	mkdirSync(SHOTS, { recursive: true });
	await page.emulateMedia({ colorScheme: scheme });
	const overflow = await page.evaluate(
		() =>
			document.documentElement.scrollWidth -
			document.documentElement.clientWidth,
	);
	expect(overflow).toBeLessThanOrEqual(0);
	await page.screenshot({ path: `${SHOTS}/${name}-${scheme}.png` });
}

test.describe("Milestone 6 Flight Deck (desktop)", () => {
	test.afterEach(async ({ request }) => {
		await mockPost(request, "realtime", { action: "restore" });
	});

	test("manages task lanes, schedules, and durable workflows across 1440x900 and 1280x800", async ({
		page,
		request,
		context,
	}) => {
		await page.setViewportSize({ width: 1440, height: 900 });
		await page.goto(`${localhostBase()}/`);
		await withPasskey(page, request, context);
		await page.goto(`${localhostBase()}/#/flightdeck`);

		const main = page.getByRole("main", { name: "Flight Deck" });
		await expect(main.locator("h1")).toHaveText("Flight Deck");

		// 1. Seeded lane & DAG tasks
		await expect(main.locator('[data-lane-slug="auth-rollout"]')).toBeVisible();
		await expect(main.locator('[data-task-id="t_verify"]')).toBeVisible();

		await shot(page, "desktop-1440x900-lanes", "light");
		await shot(page, "desktop-1440x900-lanes", "dark");
		await page.emulateMedia({ colorScheme: "light" });

		// Add task with upstream dep & owned files
		await main.getByRole("button", { name: "Add task" }).click();
		await main.getByLabel("Task title").fill("Implement passkey audit");
		await main.getByLabel(/Dependencies/).fill("t_verify");
		await main.getByLabel(/Owned files/).fill("src/auth/audit.ts");
		await main.getByRole("button", { name: "Save task" }).click();
		await proveInSheet(page);

		const auditTask = main
			.locator(".fd-task")
			.filter({ hasText: "Implement passkey audit" });
		await expect(auditTask).toBeVisible();
		await expect(auditTask).toContainText("dep:t_verify");
		await expect(auditTask).toContainText("src/auth/audit.ts");

		// Complete and Requeue t_verify
		const verifyCard = main.locator('[data-task-id="t_verify"]');
		await verifyCard.getByRole("button", { name: "Done" }).click();
		await expect(verifyCard).toContainText("done");
		await verifyCard.getByRole("button", { name: "Requeue" }).click();
		await expect(verifyCard).toContainText("pending");

		// Create new lane
		await main.getByRole("button", { name: "New lane" }).click();
		await main.getByLabel("Slug").fill("kernel-sync");
		await main.getByLabel("Title").fill("Kernel Sync");
		await main.getByLabel("Goal").fill("Coordinate rust subsystem lanes");
		await main.getByRole("button", { name: "Create lane" }).click();
		await expect(main.locator('[data-lane-slug="kernel-sync"]')).toBeVisible();
		await expect(main).toContainText("Coordinate rust subsystem lanes");

		expect(await untitledIconControls(page)).toEqual([]);
		expect(await contrastFailures(page, ".fd-page *")).toEqual([]);

		// Check 1280x800 layout on Lanes
		await page.setViewportSize({ width: 1280, height: 800 });
		await shot(page, "desktop-1280x800-lanes", "light");
		await shot(page, "desktop-1280x800-lanes", "dark");
		await page.emulateMedia({ colorScheme: "light" });

		// 2. Schedules tab
		await page.setViewportSize({ width: 1440, height: 900 });
		await main.getByRole("tab", { name: /^Schedules/ }).click();
		const schedCard = main.locator('[data-schedule-id="sched_monitor"]');
		await expect(schedCard).toBeVisible();

		await schedCard.getByRole("button", { name: "Pause" }).click();
		await expect(
			schedCard.getByRole("button", { name: "Resume" }),
		).toBeVisible();
		await schedCard.getByRole("button", { name: "Resume" }).click();
		await expect(
			schedCard.getByRole("button", { name: "Pause" }),
		).toBeVisible();

		await schedCard.getByRole("button", { name: "Run now" }).click();
		await schedCard.getByRole("button", { name: "Runs" }).click();
		await expect(schedCard).toContainText("triggered lane:auth-rollout");

		await main.getByRole("button", { name: "New schedule" }).click();
		await main.getByLabel("Name").fill("Hourly release pulse");
		await main.getByLabel("Target address").fill("lane:auth-rollout");
		await main.getByLabel("Prompt").fill("Check stalled lease claims");
		await main.getByRole("button", { name: "Save schedule" }).click();
		await expect(main).toContainText("Hourly release pulse");

		await shot(page, "desktop-1440x900-schedules", "light");
		await shot(page, "desktop-1440x900-schedules", "dark");
		await page.emulateMedia({ colorScheme: "light" });
		expect(await contrastFailures(page, ".fd-page *")).toEqual([]);

		// 3. Workflows tab
		await main.getByRole("tab", { name: /^Workflows/ }).click();
		const wfCard = main.locator('[data-workflow-name="release-check"]');
		await expect(wfCard).toBeVisible();
		await wfCard.getByRole("button", { name: "Run" }).click();

		const wfRuns = main.getByRole("region", { name: "Workflow runs" });
		await expect(wfRuns).toBeVisible();
		await expect(wfRuns).toContainText("release-check: checks green");

		await shot(page, "desktop-1440x900-workflows", "light");
		await shot(page, "desktop-1440x900-workflows", "dark");
		await page.emulateMedia({ colorScheme: "light" });
		expect(await contrastFailures(page, ".fd-page *")).toEqual([]);
	});
});
