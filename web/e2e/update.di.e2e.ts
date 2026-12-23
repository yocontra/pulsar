import type { Page } from "@playwright/test";
import { DIST, resetBuild, serve, stageBuild } from "./builds.ts";
import { expect, scrollConversationUp, test } from "./fixtures.ts";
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

const updateToast = (page: Page) =>
	page.locator("[data-sonner-toast]", { hasText: "Pulsar updated" });

test("idle app stages a build without replacing the open document", async ({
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
	const conversation = page.locator(".ds-scroller > div").last();
	// Scroll up with the wheel, as a reader does: the conversation follows
	// the bottom until a user gesture leaves it, and a script-set scrollTop
	// is not one. Mobile WebKit has no mouse.wheel, so the phone dispatches the
	// wheel event the conversation listens for, then scrolls. Then wait for
	// diagrams and images to finish resizing.
	const up = await conversation.evaluate((el) => el.scrollHeight * (2 / 3));
	if (isPhone()) await scrollConversationUp(conversation, up);
	else {
		await conversation.hover();
		await page.mouse.wheel(0, -up);
	}
	const scrollTop = () => conversation.evaluate((el) => el.scrollTop);
	let before = -1;
	await expect
		.poll(async () => {
			const last = before;
			await page.waitForTimeout(300);
			before = await scrollTop();
			return before === last;
		})
		.toBe(true);
	expect(
		await conversation.evaluate(
			(el) => el.scrollHeight - el.clientHeight - el.scrollTop,
		),
	).toBeGreaterThan(200);
	// The daemon keeps the running build's files after a deploy.
	await serve(request, { root: next.root, previous: [DIST] });
	await mockPost(request, "restart");
	await expect(page.getByText("Pulsar updated", { exact: true })).toBeVisible({
		timeout: 20000,
	});
	expect(await marked(page)).toBe(true);
	expect(await ownBuild(page)).not.toBe(next.build);
	expect(Math.abs((await scrollTop()) - before)).toBeLessThan(3);
	expect(new URL(page.url()).hash).toBe(route);
	const input = page.locator(".composer").last().locator(".composer-input");
	await expect(input).toHaveValue("half a thought, not sent yet");
	await expect(updateToast(page)).toBeVisible();
});

test("an update while typing shows the Reload prompt and keeps the draft", async ({
	page,
	request,
}) => {
	test.slow();
	const composer = await openComposer(page, request, "name=apparish-auth");
	const input = composer.locator(".composer-input");
	const toast = updateToast(page);
	await input.fill("still typ");
	const next = stageBuild();
	await mark(page);
	await serve(request, { root: next.root, previous: [DIST] });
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
	await expect.poll(() => ownBuild(page)).toBe(next.build);
	await expect(
		page.locator(".composer").last().locator(".composer-input"),
	).toHaveValue(typed);
});

test("an update that cannot be loaded does not reload in a loop", async ({
	page,
	request,
}) => {
	test.slow();
	await openComposer(page, request, "name=apparish-auth");
	let loads = 0;
	page.on("load", () => loads++);
	await mark(page);
	await page.waitForTimeout(4_500);
	await serve(request, {
		webBuild: "0123456789ab",
		previous: [DIST],
	});
	await mockPost(request, "restart");
	await expect(updateToast(page)).toBeVisible({ timeout: 20_000 });
	await mark(page);
	await page.waitForTimeout(7_000);
	expect(await marked(page)).toBe(true);
	expect(loads).toBe(0);
});

test("a background app waits for the complete shell before updating", async ({
	page,
	request,
}) => {
	test.slow();
	await openComposer(page, request, "name=apparish-auth");
	const next = stageBuild();
	await mark(page);
	await page.evaluate(() => {
		Object.defineProperty(document, "hidden", {
			configurable: true,
			value: true,
		});
		Object.defineProperty(navigator, "serviceWorker", {
			configurable: true,
			value: {
				getRegistration: async () => ({
					update: async () => {
						document.body.dataset.updating = "yes";
					},
				}),
			},
		});
		Object.defineProperty(window, "caches", {
			configurable: true,
			value: {
				match: async () =>
					document.body.dataset.ready === "yes"
						? new Response("complete")
						: undefined,
			},
		});
	});
	await serve(request, { root: next.root, previous: [DIST] });
	await mockPost(request, "restart");
	await expect
		.poll(() => page.evaluate(() => document.body.dataset.updating))
		.toBeUndefined();
	await page.evaluate(() => {
		Object.defineProperty(document, "hidden", {
			configurable: true,
			value: false,
		});
		document.dispatchEvent(new Event("visibilitychange"));
	});
	await expect(page.locator("body")).toHaveAttribute("data-updating", "yes", {
		timeout: 18000,
	});
	expect(await marked(page)).toBe(true);
	await page.evaluate(() => {
		document.body.dataset.ready = "yes";
	});
	await expect(page.getByText("Pulsar updated", { exact: true })).toBeVisible({
		timeout: 20000,
	});
	expect(await marked(page)).toBe(true);
	await expect(page.locator(".composer-input").last()).toBeVisible();
	await page.goto("about:blank");
});
