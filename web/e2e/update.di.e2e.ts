import type { Page } from "@playwright/test";
import { resetBuild, serve, stageBuild } from "./builds.ts";
import { expect, test } from "./fixtures.ts";
import { isPhone, mockPost, openComposer } from "./helpers.ts";

test.afterEach(resetBuild);

const ownBuild = (page: Page) =>
	page
		.evaluate(() =>
			document
				.querySelector('meta[name="pulsar-build"]')
				?.getAttribute("content"),
		)
		.catch(() => null);
const mark = (page: Page) =>
	page.evaluate(() => {
		(window as { __beforeUpdate?: boolean }).__beforeUpdate = true;
	});
const marked = (page: Page) =>
	page
		.evaluate(
			() => (window as { __beforeUpdate?: boolean }).__beforeUpdate === true,
		)
		.catch(() => null);

test("idle app auto-reloads into new build keeping draft, typing shows Reload prompt, unreachable avoids loop", async ({
	page,
	request,
}) => {
	test.slow();
	const composer = await openComposer(page, request, "name=apparish-auth");
	await composer
		.locator(".composer-input")
		.fill("half a thought, not sent yet");
	await composer.locator(".composer-input").blur();
	const route = new URL(page.url()).hash;
	const next = stageBuild();
	await mark(page);
	await page.waitForTimeout(4_500);
	await serve(request, { root: next.root });
	await mockPost(request, "restart");
	await expect.poll(() => marked(page), { timeout: 20_000 }).toBe(false);
	await expect.poll(() => ownBuild(page)).toBe(next.build);
	expect(new URL(page.url()).hash).toBe(route);
	const input = page.locator(".composer").last().locator(".composer-input");
	await expect(input).toHaveValue("half a thought, not sent yet");
	const toast = page.locator("[data-sonner-toast]", {
		hasText: "Pulsar updated",
	});
	await expect(toast).toHaveCount(0);

	await input.fill("still typ");
	const next2 = stageBuild();
	await mark(page);
	await serve(request, { root: next2.root });
	await mockPost(request, "restart");
	for (let i = 0; i < 40 && !(await toast.isVisible()); i++) {
		await input.press("i");
		await page.waitForTimeout(500);
	}
	await expect(toast).toBeVisible();
	expect(await marked(page)).toBe(true);
	const typed = await input.inputValue();
	const reload = toast.getByRole("button", { name: "Reload" });
	await (isPhone() ? reload.tap() : reload.click());
	await expect.poll(() => marked(page), { timeout: 20_000 }).toBe(false);
	await expect.poll(() => ownBuild(page)).toBe(next2.build);
	await expect(
		page.locator(".composer").last().locator(".composer-input"),
	).toHaveValue(typed);

	let loads = 0;
	page.on("load", () => loads++);
	await mark(page);
	await page.waitForTimeout(4_500);
	await serve(request, { webBuild: "0123456789ab" });
	await mockPost(request, "restart");
	await expect.poll(() => marked(page), { timeout: 20_000 }).toBe(false);
	await expect(toast).toBeVisible({ timeout: 20_000 });
	await mark(page);
	await page.waitForTimeout(7_000);
	expect(await marked(page)).toBe(true);
	expect(loads).toBe(1);
});
