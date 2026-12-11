import type { APIRequestContext, Page } from "@playwright/test";
import { expect, scrollConversationUp, test } from "./fixtures.ts";
import { mockRealtime, openAgent } from "./helpers.ts";

const scroller = (page: Page) => page.locator(".ds-scroller > div").first();
const fromEnd = (page: Page) =>
	scroller(page).evaluate((s) => s.scrollHeight - s.scrollTop - s.clientHeight);
const say = (request: APIRequestContext, id: string, text: string) =>
	mockRealtime(request, { action: "transcript", id, text });
const reply = (tag: string) =>
	`${tag}: ${"A reply that wraps over several lines so the conversation grows. ".repeat(6)}`;

const onScreen = (page: Page) =>
	scroller(page).evaluate((s) => {
		const box = s.getBoundingClientRect();
		const turns = Array.from(s.querySelectorAll(".ds-conv > *"));
		const out = turns
			.map((el, i) => ({ i, r: el.getBoundingClientRect() }))
			.filter(({ r }) => r.top >= box.top && r.top < box.bottom)
			.slice(0, 6)
			.map(({ i, r }) => {
				turns[i]!.setAttribute("data-e2e-mark", String(r.top));
				return r.top;
			});
		if (!out.length) throw new Error("no turn on screen");
		return out;
	});

const moved = (page: Page) =>
	scroller(page).evaluate((s) => {
		const mark = s.querySelector("[data-e2e-mark]");
		if (!mark) throw new Error("every marked turn was replaced");
		return Math.abs(
			mark.getBoundingClientRect().top -
				Number(mark.getAttribute("data-e2e-mark")),
		);
	});

async function open(
	page: Page,
	request: APIRequestContext,
	selector: string,
	atEnd = true,
) {
	const id = await openAgent(page, request, selector, { ready: true });
	await expect(
		page.locator(".transcript .ds-conv > :visible").first(),
	).toBeVisible();
	if (atEnd) await expect.poll(() => fromEnd(page)).toBeLessThan(2);
	await page.waitForTimeout(500);
	return id;
}

test("at end follows replies; scrolled up keeps reader position across new replies and Load earlier", async ({
	page,
	request,
}) => {
	const id = await open(page, request, "status=idle machine=edge-19");
	const follow = reply(`follow ${Date.now().toString(36)}`);
	await say(request, id, follow);
	await expect(page.locator(".transcript")).toContainText(follow.slice(0, 40));
	await expect.poll(() => fromEnd(page)).toBeLessThan(2);
	await expect(
		page.locator(".ev", { hasText: follow.slice(0, 40) }),
	).toBeInViewport();

	await scrollConversationUp(scroller(page), 1200);
	await page.waitForTimeout(300);
	await onScreen(page);
	const below = reply(`below ${Date.now().toString(36)}`);
	await say(request, id, below);
	await expect(page.locator(".transcript")).toContainText(below.slice(0, 40));
	await page.waitForTimeout(300);
	expect(await moved(page)).toBeLessThan(2);
	expect(await fromEnd(page)).toBeGreaterThan(400);

	await open(page, request, "name=apparish-auth", false);
	const earlier = page.locator(".load-earlier");
	await scrollConversationUp(scroller(page), "top");
	await expect(earlier).toBeInViewport();
	await page.waitForTimeout(300);
	await onScreen(page);
	const count = await page.locator(".transcript .ev").count();
	await earlier.click();
	await expect
		.poll(() => page.locator(".transcript .ev").count())
		.not.toBe(count);
	await page.waitForTimeout(300);
	expect(await moved(page)).toBeLessThan(2);
});
