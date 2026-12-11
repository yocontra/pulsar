import type { Locator, Page } from "@playwright/test";
import { expect, test } from "./fixtures.ts";
import { isPhone, openAgent } from "./helpers.ts";
import { openContainingWorkGroups } from "./work-groups.ts";

async function colorOf(dot: Locator, name: string): Promise<string> {
	await expect(dot, `${name}'s dot`).toHaveCount(1);
	await dot.scrollIntoViewIfNeeded();
	const c = await dot.evaluate((el) => getComputedStyle(el).backgroundColor);
	expect(c, `${name}'s dot is painted`).not.toMatch(/rgba\(0, 0, 0, 0\)/);
	return c;
}

async function openList(page: Page, lead: string, phone: boolean) {
	if (phone) {
		const section = page.locator(`[data-subs-section="${lead}"]`).last();
		const toggle = section.locator(".p-sa-toggle");
		await expect(toggle).toContainText("30 subagents");
		if ((await toggle.getAttribute("aria-expanded")) !== "true")
			await toggle.click();
		return section;
	}
	const project = page.locator('[data-node="m:studio/p:apparish"]');
	if ((await project.getAttribute("aria-expanded")) !== "true")
		await project.locator(".chev").click();
	const toggle = page.locator(`[data-subs="${lead}"]`);
	await expect(toggle).toHaveText("30 subagents");
	if ((await toggle.getAttribute("aria-expanded")) !== "true")
		await toggle.click();
	return page.locator(".tree");
}

test("a subagent keeps one consistent color across list, chat, and page", async ({
	page,
	request,
}) => {
	const phone = isPhone();
	await page.addInitScript(() =>
		localStorage.setItem("pulsar.showFinishedSubagents", "1"),
	);
	const lead = await openAgent(page, request, "name=chat-blocks", {
		ready: true,
	});
	const list = await openList(page, lead, phone);
	const row = (name: string) =>
		list
			.locator("[data-subagent]")
			.filter({ has: page.getByText(name, { exact: true }) });
	const [parserColor, reviewerColor, taskColor] = [
		await colorOf(row("parser").locator(".ds-agent-mark"), "parser"),
		await colorOf(row("reviewer").locator(".ds-agent-mark"), "reviewer"),
		await colorOf(
			row("Find other refresh callers").locator(".ds-agent-mark"),
			"Find other refresh callers",
		),
	];
	await expect(row("parser").locator(".ds-agent-mark")).toHaveAttribute(
		"data-agent-color",
		"blue",
	);
	expect(parserColor).not.toBe(reviewerColor);
	if (phone)
		await page
			.locator(`[data-subs-section="${lead}"]`)
			.last()
			.locator(".p-sa-toggle")
			.click();

	const conv = page.locator(".ds-conv").last();
	expect(
		await colorOf(
			conv
				.locator(".ds-notice-turn")
				.filter({ hasText: "Four fixes ready for review" })
				.locator(".ds-agent-mark"),
			"parser",
		),
	).toBe(parserColor);
	const card = conv
		.locator('.ds-task[data-tool="Agent"]')
		.filter({ hasText: "Find other refresh callers" })
		.first();
	await openContainingWorkGroups(card);
	expect(
		await colorOf(card.locator(".ds-tool-head .ds-agent-mark"), "task"),
	).toBe(taskColor);
	await card.locator(".ds-tool-head").click();
	const link = card.locator("[data-subagent-link]");
	await link.click();
	const title = phone
		? page.locator(".p-sub-header .p-nav-title h1").last()
		: page.locator(".sub-title");
	await expect(title).toContainText("Find other refresh callers");
	expect(await colorOf(title.locator(".ds-agent-mark"), "page title")).toBe(
		taskColor,
	);
});
