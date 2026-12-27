import { devices } from "@playwright/test";
import { expect, test } from "../fixtures.ts";
import { realAgents } from "./helpers.ts";

const { defaultBrowserType: _, ...phone } = devices["iPhone 13 Mini"];
test.use({ ...phone, browserName: "webkit" });

test("no Subagents bar for an agent with none listed (phone) @real", async ({
	page,
	request,
}) => {
	const ids = await realAgents(request);
	for (const [id, name] of [
		[ids.fixer, "fixer"],
		[ids.reviewer, "reviewer"],
	] as const) {
		await page.goto(`/#/a/${encodeURIComponent(id)}`);
		const header = page.locator(".p-agent-header").last();
		await expect(header.locator(".p-nav-title")).toContainText(name, {
			timeout: 15_000,
		});
		await expect(header.locator(".cw-conv-line")).toBeVisible();
		await expect(page.locator("[data-subs-section]")).toHaveCount(0);
		await expect(page.locator(".p-subs-bar")).toHaveCount(0);
		await expect(header).not.toContainText(/subagent/i);
	}
});
