import type { Page } from "@playwright/test";
import { expect, ready, test } from "./fixtures.ts";
import { isPhone, mockPost, openAgent, topPage } from "./helpers.ts";
import { contrastFailures } from "./ui-audit.ts";

const DAY = 86_400_000;

const reading = (o: {
	machine: string;
	harness: string;
	window: string;
	label: string;
	used: number;
}) => ({
	machine: o.machine,
	harness: o.harness,
	account: o.harness === "codex" ? "codex" : "",
	window: o.window,
	label: o.label,
	usedPercent: o.used,
	reached: o.used >= 100,
	resetsAt: Date.now() + 2 * DAY,
	at: Date.now() - 60_000,
	plan: null,
});

const HIGH = [
	reading({
		machine: "studio",
		harness: "codex",
		window: "m10080",
		label: "Weekly",
		used: 88,
	}),
	reading({
		machine: "mbp-a",
		harness: "claude",
		window: "seven_day",
		label: "Weekly",
		used: 100,
	}),
];

const view = (page: Page) =>
	isPhone() ? topPage(page) : page.getByRole("main", { name: "Usage" });
const tap = (el: ReturnType<Page["locator"]>) =>
	isPhone() ? el.tap() : el.click();

async function openSettings(page: Page, phone: boolean) {
	if (phone) {
		await page.evaluate(() => {
			location.hash = "#/settings";
		});
		const group = page.getByRole("region", { name: "Usage limits" });
		await expect(group).toBeVisible();
		return group;
	}
	await page.getByRole("button", { name: "Settings", exact: true }).click();
	await page
		.getByRole("navigation", { name: "Settings sections" })
		.getByRole("button", { name: "Usage limits" })
		.click();
	return page.locator('section[aria-labelledby="set-x-usage-limits"]');
}

test.afterEach(async ({ request }) => {
	await mockPost(request, "usage", { reset: true });
});

test("Usage page lists limits across harnesses, plans, and states", async ({
	page,
	request,
}) => {
	const now = Date.now();
	await ready(page);
	await page.evaluate(() => {
		location.hash = "#/usage";
	});
	const u = view(page);
	const rows = u.getByTestId("limit-row");
	await expect(rows.first()).toContainText("Codex · Weekly");
	await expect(rows.first()).toContainText("62% used");
	await expect(rows.first()).toHaveAttribute("data-level", "ok");

	await mockPost(request, "usage", {
		limits: [
			{
				...reading({
					machine: "studio",
					harness: "claude",
					window: "five_hour",
					label: "5-hour",
					used: 41,
				}),
				resetsAt: now + 3 * 3_600_000,
				at: now - DAY,
				plan: "Test Plan",
			},
			{
				...reading({
					machine: "mbp-a",
					harness: "claude",
					window: "seven_day",
					label: "Weekly",
					used: 83,
				}),
				at: now - 5 * 60_000,
				plan: "Test Plan",
			},
			{
				...reading({
					machine: "studio",
					harness: "opencode",
					window: "weekly",
					label: "Weekly",
					used: 100,
				}),
				account: "opencode-go",
				plan: "Go",
			},
		],
	});
	await page.reload();
	await expect(rows).toHaveCount(3);
	await expect(rows.filter({ hasText: "Claude Code · 5-hour" })).toContainText(
		"(Test Plan)",
	);
	await expect(
		rows.filter({ hasText: "Claude Code · Weekly" }),
	).toHaveAttribute("data-level", "near");
	await expect(rows.filter({ hasText: "OpenCode · Weekly" })).toHaveAttribute(
		"data-level",
		"reached",
	);
	expect(await contrastFailures(page, ".limits *")).toEqual([]);
});

test("session header limit chip and limit warning toast open Usage", async ({
	page,
	request,
}) => {
	const phone = isPhone();
	await mockPost(request, "usage", { limits: HIGH });
	await openAgent(page, request, "name=codex@apparish");
	const chip = page.getByTestId("limit-chip");
	await expect(chip).toHaveText(phone ? "88%" : "Weekly limit: 88%");
	await tap(chip);
	await expect(page).toHaveURL(/#\/usage$/);

	await mockPost(request, "realtime", {
		action: "limit",
		warning: {
			harness: "codex",
			label: "Weekly",
			level: 95,
			reached: false,
			usedPercent: 96,
			resetsAt: Date.now() + DAY,
		},
	});
	const card = page.locator("[data-sonner-toast]");
	await expect(card).toContainText("Codex is at 96% of its weekly limit");
	await tap(card.getByRole("button", { name: "Open usage" }));
	await expect(page).toHaveURL(/#\/usage$/);
});

test("Settings: toggle usage warnings off/on and change thresholds", async ({
	page,
}) => {
	const phone = isPhone();
	await ready(page);
	const section = await openSettings(page, phone);
	const put = (match: (b: Record<string, unknown>) => boolean) =>
		page.waitForRequest(
			(r) =>
				r.url().endsWith("/api/v1/usage/limits") &&
				r.method() === "PUT" &&
				match(r.postDataJSON()),
		);
	const toggle = phone
		? section.locator('[data-setting="usage-limits"]')
		: section.getByRole("switch", { name: "Usage limit warnings" });
	const state = phone
		? section.getByRole("checkbox", { name: "Usage Limit Warnings" })
		: toggle;
	const off = put((b) => b.enabled === false);
	await tap(toggle);
	await off;
	await expect(state).not.toBeChecked();
	const on = put((b) => b.enabled === true);
	await tap(toggle);
	await on;
	await expect(state).toBeChecked();

	const saved = put((b) => String(b.thresholds) === "70,90");
	if (phone) {
		const row = section.locator('[data-setting="usage-limit-thresholds"]');
		await row.tap();
		await page
			.getByTestId("actions")
			.getByRole("button", { name: "70%, 90%" })
			.tap();
		await saved;
		await expect(row).toContainText("70%, 90%");
		return;
	}
	const input = section.getByRole("textbox", {
		name: "Warn at these percentages",
	});
	await input.fill("0, 120");
	await input.press("Enter");
	await expect(section.getByRole("alert")).toContainText(
		"Up to 3 values from 1 to 99",
	);
	await input.fill("90, 70");
	await input.press("Enter");
	await saved;
	await page.reload();
	await expect(
		(await openSettings(page, false)).getByRole("textbox", {
			name: "Warn at these percentages",
		}),
	).toHaveValue("70, 90");
});
