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

async function onScreen(page: Page): Promise<number[]> {
	return scroller(page).evaluate((s) => {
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
}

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
	await page.waitForTimeout(800);
	if (atEnd) await expect.poll(() => fromEnd(page)).toBeLessThan(2);
	return id;
}

test("at the end, a new reply follows the end", async ({ page, request }) => {
	const id = await open(page, request, "status=idle machine=edge-19");
	const text = reply(`follow ${Date.now().toString(36)}`);
	await say(request, id, text);
	await expect(page.locator(".transcript")).toContainText(text.slice(0, 40));
	await expect.poll(() => fromEnd(page)).toBeLessThan(2);
	await expect(
		page.locator(".ev", { hasText: text.slice(0, 40) }),
	).toBeInViewport();
});

test("scrolled up, a new reply below leaves the reader in place", async ({
	page,
	request,
}) => {
	const id = await open(page, request, "status=idle machine=edge-19");
	await scrollConversationUp(scroller(page), 1200);
	await page.waitForTimeout(400);
	await onScreen(page);
	const text = reply(`below ${Date.now().toString(36)}`);
	await say(request, id, text);
	await expect(page.locator(".transcript")).toContainText(text.slice(0, 40));
	await page.waitForTimeout(400);
	expect(await moved(page)).toBeLessThan(2);
	expect(await fromEnd(page)).toBeGreaterThan(400);
});

test("scrolled up, content that grows above leaves the reader in place", async ({
	page,
	request,
}) => {
	await open(page, request, "status=idle machine=edge-19");
	await scrollConversationUp(scroller(page), 1200);
	await page.waitForTimeout(400);
	await onScreen(page);
	await scroller(page).evaluate(async (s) => {
		const box = s.getBoundingClientRect();
		const above = Array.from(
			s.querySelectorAll<HTMLElement>(".ds-conv > *"),
		).filter((el) => el.getBoundingClientRect().bottom < box.top);
		const el = above.at(-1);
		if (!el) throw new Error("no turn above the screen");
		el.style.paddingBottom = "300px";
		await new Promise((r) => requestAnimationFrame(() => r(null)));
	});
	await page.waitForTimeout(200);
	expect(await moved(page)).toBeLessThan(2);
});

test('"Load earlier messages" keeps the reader\'s place', async ({
	page,
	request,
}) => {
	await open(page, request, "name=apparish-auth", false);
	const earlier = page.locator(".load-earlier");
	await scrollConversationUp(scroller(page), "top");
	await expect(earlier).toBeInViewport();
	await page.waitForTimeout(400);
	await onScreen(page);
	const count = await page.locator(".transcript .ev").count();
	await earlier.click();
	await expect
		.poll(() => page.locator(".transcript .ev").count())
		.not.toBe(count);
	await page.waitForTimeout(400);
	expect(await moved(page)).toBeLessThan(2);
});
