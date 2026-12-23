import type { Page } from "@playwright/test";
import { expect, ready, test } from "./fixtures.ts";
import { isPhone, mockPost, openAgent, topPage } from "./helpers.ts";
import { contrastFailures } from "./ui-audit.ts";

const DAY = 86_400_000;
const reading = (
	machine: string,
	harness: string,
	window: string,
	label: string,
	usedPercent: number,
) => ({
	machine,
	harness,
	account: harness === "codex" ? "codex" : "",
	window,
	label,
	usedPercent,
	reached: usedPercent >= 100,
	resetsAt: Date.now() + 2 * DAY,
	at: Date.now() - 60_000,
	plan: null,
});
const tap = (el: ReturnType<Page["locator"]>) =>
	isPhone() ? el.tap() : el.click();

async function openSettings(page: Page, phone: boolean) {
	if (phone) {
		await page.evaluate(() => (location.hash = "#/settings"));
		await page
			.getByRole("button", { name: "Usage limits", exact: true })
			.click();
		const group = page.getByRole("region", { name: "Usage limits" });
		await expect(group).toBeVisible();
		return group;
	}
	// The section is in the URL: after a reload the dialog is already open.
	if (!/#\/settings/.test(page.url()))
		await page.getByRole("button", { name: "Settings", exact: true }).click();
	await page
		.getByRole("navigation", { name: "Settings sections" })
		.getByRole("button", { name: "Usage limits" })
		.click();
	return page.locator('section[aria-labelledby="set-x-usage-limits"]');
}

test.afterEach(({ request }) => mockPost(request, "usage", { reset: true }));

test("Usage lists limits across plans, chip/toast open Usage, and Settings updates thresholds", async ({
	page,
	request,
}) => {
	const [phone, now] = [isPhone(), Date.now()];
	await ready(page);
	await page.evaluate(() => (location.hash = "#/usage"));
	const rows = (
		phone ? topPage(page) : page.getByRole("main", { name: "Usage" })
	).getByTestId("limit-row");
	await expect(rows.first()).toContainText("Codex · Weekly");

	await mockPost(request, "usage", {
		limits: [
			reading("studio", "antigravity", "5h", "5-hour", 0),
			{
				...reading("studio", "claude", "five_hour", "5-hour", 41),
				resetsAt: now + 3 * 3_600_000,
				at: now - DAY,
				plan: "Test Plan",
			},
			{
				...reading("mbp-a", "claude", "seven_day", "Weekly", 83),
				at: now - 5 * 60_000,
				plan: "Test Plan",
			},
			{
				...reading("studio", "opencode", "weekly", "Weekly", 100),
				account: "opencode-go",
				plan: "Go",
			},
		],
	});
	await page.reload();
	await expect(rows).toHaveCount(4);
	await expect(
		rows.filter({ hasText: /Antigravity · 5-hour/ }).getByRole("meter"),
	).toHaveAttribute("aria-valuenow", "0");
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

	await mockPost(request, "usage", {
		limits: [reading("studio", "codex", "m10080", "Weekly", 88)],
	});
	await openAgent(page, request, "name=codex@apparish");
	const chip = page.getByTestId("limit-chip");
	await expect(chip).toHaveText(phone ? "Weekly 88%" : "Weekly limit: 88%");
	await expect(chip).toHaveAccessibleName(/Weekly limit: 88%/);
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
			resetsAt: now + DAY,
		},
	});
	const card = page.locator("[data-sonner-toast]");
	await expect(card).toContainText("Codex is at 96% of its weekly limit");
	await tap(card.getByRole("button", { name: "Open usage" }));
	await expect(page).toHaveURL(/#\/usage$/);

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
	const off = put((b) => b.enabled === false);
	await tap(toggle);
	await off;
	const on = put((b) => b.enabled === true);
	await tap(toggle);
	await on;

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
