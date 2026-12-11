import type { Page } from "@playwright/test";
import { current, resetBuild, serve, stageBuild } from "./builds.ts";
import { expect, test } from "./fixtures.ts";
import { apiGet, mockPost } from "./helpers.ts";

test.afterEach(resetBuild);

const app = (page: Page) => page.locator('[data-node="m:studio"]');
const DOWNLOAD_ERRORS =
	/Failed to load resource|dynamically imported module|Unable to preload/;
const allow = (errors: string[], re: RegExp) =>
	errors.splice(0, errors.length, ...errors.filter((e) => !re.test(e)));
const controlled = (page: Page) =>
	page.evaluate(async () => {
		await navigator.serviceWorker.ready;
		if (!navigator.serviceWorker.controller)
			await new Promise((ok) =>
				navigator.serviceWorker.addEventListener("controllerchange", ok, {
					once: true,
				}),
			);
	});

test.describe("first load & chunk recovery", () => {
	test("slow network shows loading screen, and chunk failures recover or show Retry", async ({
		page,
		context,
		errors,
	}) => {
		test.setTimeout(90_000);
		const cdp = await context.newCDPSession(page);
		await cdp.send("Network.enable");
		await cdp.send("Network.emulateNetworkConditions", {
			offline: false,
			latency: 400,
			downloadThroughput: 50_000,
			uploadThroughput: 50_000,
		});
		await page.goto("/", { waitUntil: "commit" });
		await expect(page.getByText("Loading pulsar")).toBeVisible({
			timeout: 15_000,
		});
		await expect(app(page)).toBeVisible({ timeout: 60_000 });
		await cdp.send("Network.emulateNetworkConditions", {
			offline: false,
			latency: 0,
			downloadThroughput: -1,
			uploadThroughput: -1,
		});

		let lazyReqs = 0;
		await page.route(/\/_app\/DesktopApp\.[^/]+\.js$/, (r) =>
			lazyReqs++ === 0 ? r.abort("failed") : r.continue(),
		);
		await page.goto("/");
		await expect(app(page)).toBeVisible();
		expect(lazyReqs).toBe(2);

		let failing = true;
		await page.route(/\/_app\/index\.astro_[^/]+\.js$/, (r) =>
			failing ? r.fulfill({ status: 503, body: "busy" }) : r.continue(),
		);
		await page.goto("/");
		await expect(page.getByText("pulsar didn't load")).toBeVisible();
		failing = false;
		await page.getByRole("button", { name: "Retry" }).click();
		await expect(app(page)).toBeVisible();
		await expect(page.locator("#boot-error")).toBeHidden();
		allow(errors, DOWNLOAD_ERRORS);
	});
});

test("after a deploy an open app loads old lazy screens", async ({
	page,
	request,
}) => {
	const a = stageBuild();
	await serve(request, { root: a.root, webBuild: "none" });
	await page.goto("/");
	await expect(app(page)).toBeVisible();
	await serve(request, { previous: [a.root], webBuild: "none" });
	await page.evaluate(() => (location.hash = "#/usage"));
	await expect(page.getByRole("main", { name: "Usage" })).toBeVisible();
	expect(
		await page.evaluate(() =>
			document.querySelector('script[type="module"]')?.getAttribute("src"),
		),
	).toBe(a.entry);
});

test.describe("service worker updates", () => {
	test.use({ serviceWorkers: "allow" });
	test.setTimeout(60_000);

	test("upgrades the legacy worker, serves the cached shell, and reloads on restart", async ({
		page,
		request,
		errors,
	}) => {
		const old = stageBuild({ legacySw: true });
		await serve(request, { root: old.root, webBuild: "none" });
		await page.goto("/");
		await controlled(page);
		expect(await page.evaluate(() => caches.keys())).toEqual([
			"pulsar-shell-v2",
		]);

		const a = stageBuild();
		await serve(request, { root: a.root, webBuild: "none" });
		await page.reload();
		await controlled(page);
		await expect
			.poll(() => page.evaluate(() => caches.keys()), { timeout: 15_000 })
			.toContain(`pulsar-shell-${a.build}`);

		await serve(request, { htmlDelayMs: 6_000, webBuild: "none" });
		const t0 = Date.now();
		await page.reload();
		await expect(app(page)).toBeVisible();
		expect(Date.now() - t0).toBeLessThan(5_000);

		await serve(request);
		await mockPost(request, "restart");
		await expect
			.poll(
				() =>
					page
						.evaluate(() =>
							document
								.querySelector('script[type="module"]')
								?.getAttribute("src"),
						)
						.catch(() => null),
				{ timeout: 30_000 },
			)
			.toBe(current().entry);

		await expect(app(page)).toBeVisible();
		allow(errors, DOWNLOAD_ERRORS);
	});

	test("recovers a missing cached asset from the server", async ({
		page,
		context,
	}) => {
		await page.goto("/");
		await controlled(page);
		const cacheName = `pulsar-shell-${current().build}`;
		const missing = await page.evaluate(async (name) => {
			const cache = await caches.open(name);
			const script = (await cache.keys()).find((r) =>
				/\/DesktopApp\.[^/]+\.js$/.test(r.url),
			);
			if (!script)
				throw new Error("DesktopApp script missing from the installed build");
			await cache.delete(script);
			return script.url;
		}, cacheName);
		await (await context.newCDPSession(page)).send("Network.clearBrowserCache");
		await page.reload({ waitUntil: "commit" });
		await expect(app(page)).toBeVisible({ timeout: 30_000 });
		await expect
			.poll(() =>
				page.evaluate(
					async ({ missing, cacheName }) =>
						Boolean(await caches.match(missing, { cacheName })),
					{ missing, cacheName },
				),
			)
			.toBe(true);
	});
});

test("chunk load error report copies client diagnostics", async ({
	page,
	context,
	request,
	errors,
}) => {
	await mockPost(request, "client-errors");
	await context.grantPermissions(["clipboard-read", "clipboard-write"]);
	await page.route(/\/_app\/UsageView\.[^/]+\.js$/, (r) =>
		r.fulfill({ status: 404, body: "gone" }),
	);
	await page.goto("/");
	await page.evaluate(() => (location.hash = "#/usage"));
	await expect(page.locator(".st-fail .st-load-code")).toHaveText(
		/^CHUNK-(TypeError|LoadError) · UsageView\.[^ ]+\.js$/,
	);
	await expect
		.poll(
			async () =>
				(await apiGet<unknown[]>(request, "/api/v1/__mock/client-errors"))
					.length,
		)
		.toBeGreaterThanOrEqual(1);
	await page.getByRole("button", { name: "Copy details" }).click();
	expect(
		JSON.parse(await page.evaluate(() => navigator.clipboard.readText())),
	).toMatchObject({ kind: "chunk", build: current().build });
	await mockPost(request, "client-errors");
	allow(errors, DOWNLOAD_ERRORS);
});
