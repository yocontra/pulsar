import type { Page } from "@playwright/test";
import { current, resetBuild, serve, stageBuild } from "./builds.ts";
import { expect, test } from "./fixtures.ts";
import { topPage as top } from "./helpers.ts";

test.afterEach(resetBuild);

const NO_UPDATE = "none";
const usageTotal = (page: Page) => top(page).getByTestId("usage-total");
const loadedEntry = (page: Page) =>
	page.evaluate(() =>
		document.querySelector('script[type="module"]')?.getAttribute("src"),
	);

async function openApp(page: Page) {
	await page.goto("/");
	await expect(page.getByTestId("open-usage")).toBeVisible();
	await page.waitForFunction(
		() =>
			performance
				.getEntriesByType("resource")
				.some((e) => /\/_app\/ionic-lazy\./.test(e.name)) &&
			((window as { __pulsarPrefetching?: number }).__pulsarPrefetching ??
				0) === 0,
	);
	await page.waitForFunction(async () => {
		const app = document.querySelector<
			HTMLElement & { setFocus(elements: HTMLElement[]): Promise<void> }
		>("ion-app");
		if (!app?.setFocus) return false;
		const probe = document.createElement("span");
		await app.setFocus([probe]);
		const ready = probe.classList.contains("ion-focused");
		await app.setFocus([]);
		return ready;
	});
}

const watchers = new WeakMap<Page, { loads: number; failed: boolean }>();

async function watch(page: Page) {
	const seen = { loads: 0, failed: false };
	const first = !watchers.has(page);
	watchers.set(page, seen);
	const observe = () =>
		new MutationObserver(() => {
			if (document.querySelector(".st-fail, #boot-error:not([hidden])"))
				(window as unknown as { __sawFailure: () => void }).__sawFailure();
		}).observe(document, { childList: true, subtree: true, attributes: true });
	if (first) {
		page.on("load", () => {
			const cur = watchers.get(page);
			if (cur) cur.loads++;
		});
		await page.exposeFunction("__sawFailure", () => {
			const cur = watchers.get(page);
			if (cur) cur.failed = true;
		});
		await page.addInitScript(observe);
	}
	await page.evaluate(observe);
	return seen;
}

test.describe("a deploy under an open phone app", () => {
	test("lazy tabs still load from older build", async ({ page, request }) => {
		const a = stageBuild();
		await serve(request, { root: a.root, webBuild: NO_UPDATE });
		await openApp(page);
		const seen = await watch(page);
		await serve(request, { previous: [a.root], webBuild: NO_UPDATE });
		await page.getByTestId("open-usage").click();
		await expect(usageTotal(page)).toHaveText(/^\$[\d,.]+$/);
		expect(seen).toEqual({ loads: 0, failed: false });
		expect(await loadedEntry(page)).toBe(a.entry);
	});

	test("recovers when older build disappears", async ({
		page,
		request,
		errors,
	}) => {
		const a = stageBuild();
		await serve(request, { root: a.root, webBuild: NO_UPDATE });
		await openApp(page);
		const seen = await watch(page);
		await serve(request, { webBuild: NO_UPDATE });
		await page.getByTestId("open-usage").click();
		await expect(usageTotal(page)).toHaveText(/^\$[\d,.]+$/);
		expect(seen).toEqual({ loads: 1, failed: false });
		expect(await loadedEntry(page)).toBe(current().entry);
		errors.splice(
			0,
			errors.length,
			...errors.filter(
				(e) =>
					!/Failed to load resource|dynamically imported module|module script failed|Unable to preload/.test(
						e,
					),
			),
		);
	});

	test("a failed background download does not reload the app", async ({
		page,
		errors,
	}) => {
		let lost = 0;
		await page.route(
			/\/_app\/(SettingsPage|NeedsPage|InboxSections|ListFilter|IdsPage|GroupedList|BlockTitle|Menu)\./,
			async (route) => {
				if (watchers.get(page)?.loads) return route.continue();
				// Each answer at its own time, as from a slow network.
				await new Promise((r) => setTimeout(r, 15 * lost++));
				await route.fulfill({ status: 404, body: "" });
			},
		);
		await page.goto("/");
		await expect(page.getByTestId("open-usage")).toBeVisible();
		const seen = await watch(page);
		await expect.poll(() => lost).toBeGreaterThan(3);
		await page.waitForTimeout(1500);
		expect(seen).toEqual({ loads: 0, failed: false });
		// A page that you open and that is gone still reloads it.
		await page.getByTestId("tab-settings").click();
		await expect.poll(() => seen.loads).toBe(1);
		// The new page gets its files. Wait until it has them, and no late 404 comes.
		await page.waitForFunction(
			() =>
				performance
					.getEntriesByType("resource")
					.some((e) => /\/_app\/SettingsPage\./.test(e.name)) &&
				((window as { __pulsarPrefetching?: number }).__pulsarPrefetching ??
					0) === 0,
		);
		errors.length = 0;
	});
});
