import type { Page } from "@playwright/test";
import { serve, stageBuild } from "./builds.ts";
import { expect, test } from "./fixtures.ts";
import { isPhone, mockPost, openComposer } from "./helpers.ts";

const DRAFT = "half a thought, not sent yet";
const deploy = async (
	request: Parameters<typeof serve>[0],
	body: Parameters<typeof serve>[1],
) => {
	await serve(request, body);
	await mockPost(request, "restart");
};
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
const updateToast = (page: Page) =>
	page.locator("[data-sonner-toast]", { hasText: "Pulsar updated" });

test("idle app auto-reloads into new build keeping draft, typing shows Reload prompt, unreachable avoids loop", async ({
	page,
	request,
}) => {
	const composer = await openComposer(page, request, "name=apparish-auth");
	const input = composer.locator(".composer-input");
	await input.fill(DRAFT);
	await input.blur();
	const route = new URL(page.url()).hash;
	const next = stageBuild();
	await mark(page);
	await page.waitForTimeout(4_500);
	await deploy(request, { root: next.root });
	await expect.poll(() => marked(page), { timeout: 20_000 }).toBe(false);
	await expect.poll(() => ownBuild(page)).toBe(next.build);
	expect(new URL(page.url()).hash).toBe(route);
	await expect(
		page.locator(".composer").last().locator(".composer-input"),
	).toHaveValue(DRAFT);
	await expect(updateToast(page)).toHaveCount(0);

	await page
		.locator(".composer")
		.last()
		.locator(".composer-input")
		.fill("still typ");
	const next2 = stageBuild();
	await mark(page);
	await deploy(request, { root: next2.root });
	const toastShown = updateToast(page);
	for (let i = 0; i < 40 && !(await toastShown.isVisible()); i++) {
		await page
			.locator(".composer")
			.last()
			.locator(".composer-input")
			.press("i");
		await page.waitForTimeout(500);
	}
	await expect(toastShown).toBeVisible();
	expect(await marked(page)).toBe(true);
	const typed = await page
		.locator(".composer")
		.last()
		.locator(".composer-input")
		.inputValue();
	const reload = toastShown.getByRole("button", { name: "Reload" });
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
	await deploy(request, { webBuild: "0123456789ab" });
	await expect.poll(() => marked(page), { timeout: 20_000 }).toBe(false);
	await expect(updateToast(page)).toBeVisible({ timeout: 20_000 });
	await mark(page);
	await page.waitForTimeout(7_000);
	expect(await marked(page)).toBe(true);
	expect(loads).toBe(0);
});
