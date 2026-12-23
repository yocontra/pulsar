import type { APIRequestContext, Page } from "@playwright/test";
import { expect, scrollConversationUp, test } from "./fixtures.ts";
import { mockRealtime, openAgent } from "./helpers.ts";

const scroller = (p: Page) => p.locator(".ds-scroller > div").first();
const fromEnd = (p: Page) =>
	scroller(p).evaluate((s) => s.scrollHeight - s.scrollTop - s.clientHeight);
const reply = (tag: string) =>
	`${tag}: ${"A reply that wraps over several lines so the conversation grows. ".repeat(6)}`;

// Also marks turns just below the screen: "Load earlier" can rebuild the first
// turn, and a long one can be the only turn on screen.
const markScreen = (p: Page) =>
	scroller(p).evaluate((s) => {
		const box = s.getBoundingClientRect();
		const marks = Array.from(s.querySelectorAll(".ds-conv > *"))
			.map((el) => ({ el, r: el.getBoundingClientRect() }))
			.filter(({ r }) => r.top >= box.top)
			.slice(0, 6);
		if (!marks.length) throw new Error("no turn on screen");
		for (const { el, r } of marks)
			el.setAttribute("data-e2e-mark", String(r.top));
	});

const moved = (p: Page) =>
	scroller(p).evaluate((s) => {
		const mark = s.querySelector("[data-e2e-mark]");
		if (!mark) throw new Error("every marked turn was replaced");
		return Math.abs(
			mark.getBoundingClientRect().top -
				Number(mark.getAttribute("data-e2e-mark")),
		);
	});

async function open(
	p: Page,
	r: APIRequestContext,
	selector: string,
	atEnd = true,
) {
	const id = await openAgent(p, r, selector, { ready: true });
	await expect(
		p.locator(".transcript .ds-conv > :visible").first(),
	).toBeVisible();
	if (atEnd) await expect.poll(() => fromEnd(p)).toBeLessThan(2);
	await p.waitForTimeout(500);
	return id;
}

test("at end follows replies; scrolled up keeps reader position across new replies and Load earlier", async ({
	page,
	request,
}) => {
	const id = await open(page, request, "status=idle machine=edge-19");
	const follow = reply(`follow ${Date.now().toString(36)}`);
	await mockRealtime(request, { action: "transcript", id, text: follow });
	await expect(
		page.locator(".ev", { hasText: follow.slice(0, 40) }),
	).toBeInViewport();
	await expect.poll(() => fromEnd(page)).toBeLessThan(2);

	await scrollConversationUp(scroller(page), 1200);
	await page.waitForTimeout(300);
	await markScreen(page);
	const below = reply(`below ${Date.now().toString(36)}`);
	await mockRealtime(request, { action: "transcript", id, text: below });
	await expect(page.locator(".transcript")).toContainText(below.slice(0, 40));
	await page.waitForTimeout(300);
	expect(await moved(page)).toBeLessThan(2);
	expect(await fromEnd(page)).toBeGreaterThan(400);

	await open(page, request, "name=apparish-auth", false);
	const earlier = page.locator(".load-earlier");
	await scrollConversationUp(scroller(page), "top");
	await expect(earlier).toBeInViewport();
	await page.waitForTimeout(300);
	await markScreen(page);
	const count = await page.locator(".transcript .ev").count();
	await earlier.click();
	await expect
		.poll(() => page.locator(".transcript .ev").count())
		.not.toBe(count);
	await page.waitForTimeout(300);
	expect(await moved(page)).toBeLessThan(2);
});
