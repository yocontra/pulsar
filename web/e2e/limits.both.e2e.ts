import type { Page } from "@playwright/test";
import { expect, ready, test } from "./fixtures.ts";
import { H, isPhone, mockPost, openAgent, topPage } from "./helpers.ts";
import {
	contrastFailures,
	expectNoSidewaysOverflow,
	setInsets,
} from "./ui-audit.ts";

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
	// Waits for the answer: the fields are disabled until the switch is saved.
	const put = async (match: (b: Record<string, unknown>) => boolean) => {
		const res = await page.waitForResponse(
			(r) =>
				r.url().endsWith("/api/v1/usage/limits") &&
				r.request().method() === "PUT" &&
				match(r.request().postDataJSON()),
		);
		return res.request();
	};
	const toggle = phone
		? section.locator('[data-setting="usage-limits"]')
		: section.getByRole("switch", { name: "Usage limit warnings" });
	const off = put((b) => b.enabled === false);
	await tap(toggle);
	await off;
	const on = put((b) => b.enabled === true);
	await tap(toggle);
	await on;

	// "Warn at": removable chips and a field that adds one value.
	const fields = section.getByTestId("limit-thresholds");
	const chips = fields.getByRole("listitem");
	const input = fields.getByRole("textbox", { name: "Add a percentage" });
	const add = fields.getByRole("button", { name: "Add", exact: true });
	const why = section.getByRole("alert");
	let puts = 0;
	page.on("request", (r) => {
		if (
			r.url().endsWith("/api/v1/usage/limits") &&
			r.method() === "PUT" &&
			"thresholds" in r.postDataJSON()
		)
			puts++;
	});
	await expect(chips).toHaveText(["80%", "95%"]);
	await expect(input).toBeEnabled();
	await expect(add).toBeDisabled();
	// Only digits can be typed.
	await input.pressSequentially("ab-c, %");
	await expect(input).toHaveValue("");
	await input.pressSequentially("7x0");
	await expect(input).toHaveValue("70");
	const added = put((b) => String(b.thresholds) === "70,80,95");
	await input.press("Enter");
	await added;
	await expect(chips).toHaveText(["70%", "80%", "95%"]);
	await expect(input).toHaveValue("");

	// A wrong value is refused with a sentence, and nothing is saved.
	for (const [value, text] of [
		["0", "0% is not allowed. Use a number from 1 to 99."],
		["100", "100% is not allowed. Use a number from 1 to 99."],
		["80", "80% is already in the list."],
		["60", "You can have 3 values at most. Remove one first."],
	] as const) {
		await input.fill(value);
		await tap(add);
		await expect(why).toHaveText(text);
		await expect(input).toHaveAttribute(
			"aria-describedby",
			(await why.getAttribute("id")) ?? "missing",
		);
	}
	await expect(chips).toHaveText(["70%", "80%", "95%"]);
	expect(puts).toBe(1);
	await input.fill("");
	await expect(why).toHaveCount(0);

	const removed = put((b) => String(b.thresholds) === "70,95");
	const remove = fields.getByRole("button", { name: "Remove 80%" });
	if (phone) {
		const box = (await remove.boundingBox())!;
		expect(Math.min(box.width, box.height)).toBeGreaterThanOrEqual(44);
	}
	await tap(remove);
	await removed;
	await expect(chips).toHaveText(["70%", "95%"]);
	await tap(fields.getByRole("button", { name: "Remove 70%" }));
	await expect(chips).toHaveText(["95%"]);
	await tap(fields.getByRole("button", { name: "Remove 95%" }));
	await expect(why).toHaveText("Keep one value at least. Add another first.");
	await expect(chips).toHaveText(["95%"]);
	await input.fill("70");
	await tap(add);
	await expect(chips).toHaveText(["70%", "95%"]);

	await page.reload();
	const again = await openSettings(page, phone);
	await expect(
		again.getByTestId("limit-thresholds").getByRole("listitem"),
	).toHaveText(["70%", "95%"]);

	// Off: the reason is text on the page, not a tooltip.
	const offAgain = put((b) => b.enabled === false);
	await tap(
		phone
			? again.locator('[data-setting="usage-limits"]')
			: again.getByRole("switch", { name: "Usage limit warnings" }),
	);
	await offAgain;
	await expect(
		again.getByRole("textbox", { name: "Add a percentage" }),
	).toBeDisabled();
	await expect(
		again.getByRole("button", { name: "Remove 70%" }),
	).toBeDisabled();
	await expect(
		again.getByText("Turn on usage limit warnings to change this."),
	).toBeVisible();
});

test("Warn at chips wrap on a narrow phone at Larger Text", async ({
	page,
	request,
}) => {
	test.skip(!isPhone(), "phone only");
	await page.setViewportSize({ width: 390, height: 844 });
	await setInsets(page, { fontSize: 23 });
	await request.put("/api/v1/usage/limits", {
		headers: H,
		data: { enabled: true, thresholds: [50, 80, 95] },
	});
	await ready(page);
	const section = await openSettings(page, true);
	const fields = section.getByTestId("limit-thresholds");
	await expect(fields.getByRole("listitem")).toHaveText(["50%", "80%", "95%"]);
	await fields.getByRole("textbox", { name: "Add a percentage" }).fill("60");
	await fields.getByRole("button", { name: "Add", exact: true }).tap();
	await expect(section.getByRole("alert")).toBeVisible();
	await expectNoSidewaysOverflow(page, "usage limits");
	// Each remove button is inside its chip, and no chip covers another.
	const boxes: { x: number; y: number; width: number; height: number }[] = [];
	for (const chip of await fields.getByRole("listitem").all()) {
		const [c, x] = [
			(await chip.boundingBox())!,
			(await chip.getByRole("button").boundingBox())!,
		];
		expect(x.x).toBeGreaterThanOrEqual(c.x);
		expect(x.x + x.width).toBeLessThanOrEqual(c.x + c.width + 0.5);
		expect(x.width).toBeGreaterThanOrEqual(44);
		for (const b of boxes)
			expect(
				c.x >= b.x + b.width ||
					b.x >= c.x + c.width ||
					c.y >= b.y + b.height ||
					b.y >= c.y + c.height,
			).toBe(true);
		boxes.push(c);
	}
	for (const el of await fields.getByRole("button").all()) {
		const box = (await el.boundingBox())!;
		expect(box.x).toBeGreaterThanOrEqual(0);
		expect(box.x + box.width).toBeLessThanOrEqual(390);
		expect(box.height).toBeGreaterThanOrEqual(44);
	}
});
