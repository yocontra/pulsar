import { expect, ready, test } from "./fixtures.ts";
import { topPage as top } from "./helpers.ts";

function dropNetErrors(errors: string[]) {
	for (let i = errors.length - 1; i >= 0; i--)
		if (/^Failed to load resource: net::/.test(errors[i] ?? ""))
			errors.splice(i, 1);
}

test.describe("tab pages", () => {
	test("Needs You aligns, opens approvals, and shows empty state", async ({
		page,
		errors,
	}) => {
		await ready(page);
		await page.getByTestId("tab-needs").tap();
		const row = page
			.getByTestId("needs")
			.getByRole("region", { name: "Permissions" })
			.locator(".p-attn")
			.first();
		await expect(row).toHaveAttribute("data-agent", /.+/);
		const id = await row.getAttribute("data-agent");
		await page.setViewportSize({ width: 320, height: 800 });
		await page.evaluate(() =>
			document.documentElement.style.setProperty("font-size", "23px"),
		);
		const m = await row.evaluate((r) => {
			const box = (sel: string) =>
				r.querySelector(sel)!.getBoundingClientRect();
			const [t, c, line] = [
				box(".p-trail .p-quiet"),
				box(".p-attn-wrap > svg"),
				box(".p-line1"),
			];
			return {
				timeEnd: t.right,
				chevronX: c.left,
				chevronMid: c.top + c.height / 2,
				lineMid: line.top + line.height / 2,
			};
		});
		expect(m.timeEnd).toBeLessThanOrEqual(m.chevronX);
		expect(Math.abs(m.chevronMid - m.lineMid)).toBeLessThanOrEqual(2);
		await row.getByRole("button").tap();
		await expect(page).toHaveURL(
			new RegExp(`#/(a|approval)/${encodeURIComponent(id!)}$`),
		);

		await page.route("**/api/v1/attention**", (r) =>
			r.fulfill({ json: { items: [], total: 0 } }),
		);
		await page.route("**/api/v1/events**", (r) => r.abort());
		await page.goto("/#/needs");
		await expect(
			page.getByTestId("needs-empty").getByRole("heading"),
		).toHaveText("Nothing needs you.");
		dropNetErrors(errors);
	});

	test("Settings regions, focus restore, subagent toggle persistence, and Diagnostics back nav", async ({
		page,
	}) => {
		await ready(page);
		await page.getByTestId("tab-settings").tap();
		const s = page.getByTestId("settings");
		for (const name of [
			"Prove Human",
			"Appearance",
			"Subagents",
			"Diagnostics",
			"About",
		])
			await expect(s.getByRole("region", { name })).toBeVisible();
		const opener = page.locator('[data-setting="agent-activity"]');
		await opener.focus();
		await page.keyboard.press("Enter");
		const sheet = page.getByRole("dialog", {
			name: "When an agent finishes or fails",
		});
		await expect(sheet.getByRole("button").first()).toBeFocused();
		await page.goBack();
		await expect(sheet).toHaveCount(0);
		await expect(opener).toBeFocused();

		const row = s.locator('[data-setting="show-finished-subagents"]');
		await row.tap();
		await expect(
			row.getByRole("checkbox", { name: "Show Idle and Finished Subagents" }),
		).toBeChecked();
		await page.reload();
		await expect(
			page
				.getByTestId("settings")
				.getByRole("checkbox", { name: "Show Idle and Finished Subagents" }),
		).toBeChecked();

		await page.locator('[data-setting="diagnostics"]').tap();
		await expect(page).toHaveURL(/#\/diagnostics$/);
		await top(page).locator(".p-back").first().tap();
		await expect(page).toHaveURL(/#\/settings$/);
	});
});
