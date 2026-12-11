import type { Page } from "@playwright/test";
import { current, serve, stageBuild } from "./builds.ts";
import { expect, test } from "./fixtures.ts";
import { topPage as top } from "./helpers.ts";

const NO_UPDATE = "none";

const usageTotal = (page: Page) => top(page).getByTestId("usage-total");
const loadedEntry = (page: Page) =>
	page.evaluate(() =>
		document.querySelector('script[type="module"]')?.getAttribute("src"),
	);

async function openApp(page: Page) {
	await page.goto("/");
	await expect(page.getByTestId("tab-usage")).toBeVisible();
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

async function watch(page: Page) {
	const seen = { loads: 0, failed: false };
	page.on("load", () => seen.loads++);
	await page.exposeFunction("__sawFailure", () => {
		seen.failed = true;
	});
	const observe = () =>
		new MutationObserver(() => {
			if (document.querySelector(".st-fail, #boot-error:not([hidden])"))
				(window as unknown as { __sawFailure: () => void }).__sawFailure();
		}).observe(document, { childList: true, subtree: true, attributes: true });
	await page.addInitScript(observe);
	await page.evaluate(observe);
	return seen;
}

test.describe("a deploy under an open phone app", () => {
	test("its lazy tabs still load from the older build", async ({
		page,
		request,
	}) => {
		const a = stageBuild();
		await serve(request, { root: a.root, webBuild: NO_UPDATE });
		await openApp(page);
		const seen = await watch(page);
		await serve(request, { previous: [a.root], webBuild: NO_UPDATE });
		await page.getByTestId("tab-usage").click();
		await expect(usageTotal(page)).toHaveText(/^\$[\d,.]+$/);
		expect(seen).toEqual({ loads: 0, failed: false });
		expect(await loadedEntry(page)).toBe(a.entry);
	});

	test("with the older build gone, it reloads into the current one by itself", async ({
		page,
		request,
		errors,
	}) => {
		const a = stageBuild();
		await serve(request, { root: a.root, webBuild: NO_UPDATE });
		await openApp(page);
		const seen = await watch(page);
		await serve(request, { webBuild: NO_UPDATE });
		await page.getByTestId("tab-usage").click();
		await expect(usageTotal(page)).toHaveText(/^\$[\d,.]+$/);
		expect(seen).toEqual({ loads: 1, failed: false });
		expect(await loadedEntry(page)).toBe(current().entry);
		const keep = errors.filter(
			(e) =>
				!/Failed to load resource|dynamically imported module|module script failed|Unable to preload/.test(
					e,
				),
		);
		errors.splice(0, errors.length, ...keep);
	});
});
