import { mkdirSync } from "node:fs";
import type { APIRequestContext, Page } from "@playwright/test";
import {
	expect,
	localhostBase,
	proveInSheet,
	resetPasskeys,
	test,
} from "./fixtures.ts";
import { softAuthenticator } from "./soft-webauthn.ts";
import { contrastFailures } from "./ui-audit.ts";

const SHOTS =
	"/Users/contra/.gemini/antigravity-cli/brain/d11f3f3e-9472-437f-8445-59c8b80b98bf/scratch/m6-shots";
const H = { "X-Pulsar": "1" };

const top = (page: Page) =>
	page.locator("ion-nav > .ion-page:not(.ion-page-hidden)").last();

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

async function shotAndCheckOverflow(
	page: Page,
	width: number,
	name: string,
	scheme: "light" | "dark",
	errors: string[],
) {
	mkdirSync(SHOTS, { recursive: true });
	await page.emulateMedia({ colorScheme: scheme });
	const scrollWidth = await page.evaluate(
		() => document.documentElement.scrollWidth,
	);
	expect(scrollWidth).toBeLessThanOrEqual(width);
	const before = errors.filter((e) =>
		/^Refused to apply a stylesheet/.test(e),
	).length;
	await page.screenshot({ path: `${SHOTS}/${name}-${scheme}.png` });
	// WebKit screenshots inject Playwright's own stylesheet, which the CSP refuses.
	let drop =
		errors.filter((e) => /^Refused to apply a stylesheet/.test(e)).length -
		before;
	for (let i = errors.length - 1; i >= 0 && drop > 0; i--) {
		if (/^Refused to apply a stylesheet/.test(errors[i] ?? "")) {
			errors.splice(i, 1);
			drop--;
		}
	}
}

test.describe("Milestone 6 Flight Deck (phone, Duo & iPad)", () => {
	test.afterEach(async ({ request }) => {
		await mockPost(request, "realtime", { action: "restore" });
	});

	test("operates Lanes, Schedules, and Workflows on iPhone Duo unfolded (626x890)", async ({
		page,
		request,
		browserName,
		errors,
	}) => {
		test.skip(
			process.platform === "linux" && browserName === "webkit",
			"no WebAuthn in Linux WebKit",
		);
		await page.setViewportSize({ width: 626, height: 890 });
		await resetPasskeys(request);
		await softAuthenticator(page);

		await page.goto(`${localhostBase()}/#/flightdeck`);
		const view = top(page).getByTestId("flightdeck-phone");
		await expect(view.locator('[data-lane-slug="auth-rollout"]')).toBeVisible();

		await shotAndCheckOverflow(page, 626, "duo-626x890-lanes", "light", errors);
		await shotAndCheckOverflow(page, 626, "duo-626x890-lanes", "dark", errors);
		await page.emulateMedia({ colorScheme: "light" });

		// Add task + complete t_verify
		await view.getByRole("button", { name: "Add task" }).click();
		await view.getByLabel("Task title").fill("Validate Duo layout");
		await view.getByRole("button", { name: "Save task" }).click();
		await proveInSheet(page);
		await expect(view.getByText("Validate Duo layout")).toBeVisible();

		const verifyCard = view.locator('[data-task-id="t_verify"]');
		await verifyCard.getByRole("button", { name: "Done" }).click();
		await expect(verifyCard).toContainText("done");
		expect(await contrastFailures(page, ".fd-phone-body *")).toEqual([]);

		// Schedules tab
		await view.getByRole("tab", { name: /^Schedules/ }).click();
		const schedCard = view.locator('[data-schedule-id="sched_monitor"]');
		await expect(schedCard).toBeVisible();
		await schedCard.getByRole("button", { name: "Pause" }).click();
		await expect(
			schedCard.getByRole("button", { name: "Resume" }),
		).toBeVisible();
		await schedCard.getByRole("button", { name: "Resume" }).click();
		await schedCard.getByRole("button", { name: "Run now" }).click();
		await schedCard.getByRole("button", { name: "Runs" }).click();
		await expect(schedCard).toContainText("triggered lane:auth-rollout");
		await shotAndCheckOverflow(
			page,
			626,
			"duo-626x890-schedules",
			"light",
			errors,
		);
		await shotAndCheckOverflow(
			page,
			626,
			"duo-626x890-schedules",
			"dark",
			errors,
		);
		await page.emulateMedia({ colorScheme: "light" });

		// Workflows tab
		await view.getByRole("tab", { name: /^Workflows/ }).click();
		const wfCard = view.locator('[data-workflow-name="release-check"]');
		await expect(wfCard).toBeVisible();
		await wfCard.getByRole("button", { name: "Run" }).click();
		await expect(
			view.getByRole("region", { name: "Workflow runs" }),
		).toContainText("release-check: checks green");
		await shotAndCheckOverflow(
			page,
			626,
			"duo-626x890-workflows",
			"light",
			errors,
		);
		await shotAndCheckOverflow(
			page,
			626,
			"duo-626x890-workflows",
			"dark",
			errors,
		);
	});

	test("renders cleanly without overflow or contrast issues on Duo folded (466), iPhone 13 mini (375), and iPad (820)", async ({
		page,
		request,
		browserName,
		errors,
	}) => {
		test.skip(
			process.platform === "linux" && browserName === "webkit",
			"no WebAuthn in Linux WebKit",
		);
		await resetPasskeys(request);
		await softAuthenticator(page);

		// 1. iPhone Duo folded cover (466x678)
		await page.setViewportSize({ width: 466, height: 678 });
		await page.goto(`${localhostBase()}/#/flightdeck`);
		const view = top(page).getByTestId("flightdeck-phone");
		await expect(view.locator('[data-lane-slug="auth-rollout"]')).toBeVisible();
		await shotAndCheckOverflow(page, 466, "duo-466x678-lanes", "light", errors);
		await shotAndCheckOverflow(page, 466, "duo-466x678-lanes", "dark", errors);
		await page.emulateMedia({ colorScheme: "light" });
		expect(await contrastFailures(page, ".fd-phone-body *")).toEqual([]);

		// 2. iPhone 13 mini (375x812)
		await page.setViewportSize({ width: 375, height: 812 });
		await view.getByRole("tab", { name: /^Lanes/ }).click();
		await expect(view.locator('[data-task-id="t_verify"]')).toBeVisible();
		await shotAndCheckOverflow(
			page,
			375,
			"mini-375x812-lanes",
			"light",
			errors,
		);
		await shotAndCheckOverflow(page, 375, "mini-375x812-lanes", "dark", errors);
		await view.getByRole("tab", { name: /^Schedules/ }).click();
		await shotAndCheckOverflow(
			page,
			375,
			"mini-375x812-schedules",
			"light",
			errors,
		);
		await shotAndCheckOverflow(
			page,
			375,
			"mini-375x812-schedules",
			"dark",
			errors,
		);
		await page.emulateMedia({ colorScheme: "light" });
		expect(await contrastFailures(page, ".fd-phone-body *")).toEqual([]);

		// 3. iPad (820x1180)
		await page.setViewportSize({ width: 820, height: 1180 });
		await view.getByRole("tab", { name: /^Lanes/ }).click();
		await expect(view.locator('[data-lane-slug="auth-rollout"]')).toBeVisible();
		await shotAndCheckOverflow(
			page,
			820,
			"ipad-820x1180-lanes",
			"light",
			errors,
		);
		await shotAndCheckOverflow(
			page,
			820,
			"ipad-820x1180-lanes",
			"dark",
			errors,
		);
		await page.emulateMedia({ colorScheme: "light" });
		expect(await contrastFailures(page, ".fd-phone-body *")).toEqual([]);
	});
});
