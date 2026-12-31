import { expect, scrollConversationUp, test } from "./fixtures.ts";
import { openAgent } from "./helpers.ts";

test("detail level 4 opens the steps that are already shown", async ({
	page,
	request,
}) => {
	await openAgent(page, request, "name=apparish-auth", { ready: true });
	const level = page.getByRole("group", { name: "Transcript detail level" });
	await level.getByRole("button").nth(2).click();
	const rows = (open: boolean) =>
		page.locator(
			`.transcript :is(.ds-tool:not(.ds-task), .ds-reason) > [aria-expanded="${open}"]`,
		);
	await expect(rows(false).first()).toBeVisible();
	await expect(rows(true)).toHaveCount(0);
	await level.getByRole("button").nth(3).click();
	await expect(rows(false)).toHaveCount(0);
	await level.getByRole("button").nth(2).click();
	await expect(rows(true)).toHaveCount(0);
	// The mock keeps the level for the next tests.
	const r = await request.delete("/api/v1/preferences/transcript.detailLevel", {
		headers: { "X-Pulsar": "1" },
	});
	expect(await r.json()).toMatchObject({ removed: true });
});

test("a scroll while earlier messages load is kept", async ({
	page,
	request,
}) => {
	await openAgent(page, request, "name=apparish-auth", {
		ready: true,
	});
	const sc = page.locator(".ds-scroller > div").first();
	const earlier = page.locator(".load-earlier");
	await scrollConversationUp(sc, "top");
	await expect(earlier).toBeInViewport();
	await page.waitForTimeout(300);
	let send = () => {};
	const wait = new Promise<void>((resolve) => {
		send = resolve;
	});
	await page.route(
		(url) =>
			url.pathname.includes("/transcript") && url.searchParams.has("cursor"),
		async (route) => {
			await wait;
			await route.continue();
		},
	);
	const count = await page.locator(".transcript .ev").count();
	await earlier.click();
	await expect(earlier).toBeDisabled();
	await sc.hover();
	await page.mouse.wheel(0, 700);
	await expect.poll(() => sc.evaluate((s) => s.scrollTop)).toBeGreaterThan(600);
	const row = await sc.evaluateHandle((s) => {
		const top = s.getBoundingClientRect().top;
		return [...s.querySelectorAll(".ds-conv > *")].find(
			(el) => el.getBoundingClientRect().top > top + 40,
		)!;
	});
	const place = () => row.evaluate((el) => el.getBoundingClientRect().top);
	const before = await place();
	send();
	await expect
		.poll(() => page.locator(".transcript .ev").count())
		.not.toBe(count);
	await page.waitForTimeout(300);
	expect(Math.abs((await place()) - before)).toBeLessThan(2);
});
