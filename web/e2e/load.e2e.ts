import { readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import type { Page } from "@playwright/test";
import { current, DIST, serve, stageBuild } from "./builds.ts";
import { expect, test } from "./fixtures.ts";
import { apiGet, H, mockPost } from "./helpers.ts";

const app = (page: Page) => page.locator('[data-node="m:studio"]');
const errorScreen = (page: Page) => page.locator("#boot-error");
const DOWNLOAD_ERRORS =
	/Failed to load resource|dynamically imported module|Unable to preload/;
const allow = (errors: string[], re: RegExp) =>
	errors.splice(0, errors.length, ...errors.filter((e) => !re.test(e)));
const largestScript = () =>
	`/_app/${
		readdirSync(join(DIST, "_app"))
			.filter((f) => f.endsWith(".js"))
			.sort(
				(a, b) =>
					statSync(join(DIST, "_app", b)).size -
					statSync(join(DIST, "_app", a)).size,
			)[0]
	}`;
async function controlled(page: Page) {
	await page.evaluate(async () => {
		await navigator.serviceWorker.ready;
		if (!navigator.serviceWorker.controller)
			await new Promise((ok) =>
				navigator.serviceWorker.addEventListener("controllerchange", ok, {
					once: true,
				}),
			);
	});
}

test.describe("first load & chunk recovery", () => {
	test("slow network + no-JS show loading screen, and chunk failures recover or show Retry", async ({
		page,
		context,
		browser,
		errors,
	}) => {
		test.setTimeout(90_000);
		const noJs = await browser.newContext({ javaScriptEnabled: false });
		const noJsPage = await noJs.newPage();
		await noJsPage.goto("/");
		await expect(noJsPage.getByText("Loading pulsar")).toBeVisible();
		await noJs.close();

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
		await expect(errorScreen(page)).toBeHidden();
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

	test("upgrades legacy worker, serves cached shell, reloads on restart, and recovers missing cached asset", async ({
		page,
		context,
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

		await page.evaluate(async (name) => {
			const c = await caches.open(name);
			for (const r of await c.keys())
				if (/DesktopApp/.test(r.url)) await c.delete(r);
		}, `pulsar-shell-${current().build}`);
		await (await context.newCDPSession(page)).send("Network.clearBrowserCache");
		await page.reload().catch((e: Error) => {
			if (!/ERR_ABORTED/.test(e.message)) throw e;
		});
		await expect(app(page)).toBeVisible({ timeout: 30_000 });
		allow(errors, DOWNLOAD_ERRORS);
	});
});

test("static headers and chunk load error report", async ({
	page,
	context,
	request,
	errors,
}) => {
	const index = await request.get("/", {
		headers: { "Accept-Encoding": "gzip, br" },
	});
	expect(index.headers()["content-encoding"]).toBe("br");
	expect(index.headers()["cache-control"]).toBe("no-cache");
	expect(index.headers()["content-security-policy"]).toContain(
		"script-src 'self'",
	);
	const js = await request.get(largestScript(), {
		headers: { "Accept-Encoding": "gzip" },
	});
	expect(js.headers()["cache-control"]).toBe(
		"public, max-age=31536000, immutable",
	);
	expect(
		(await request.get("/api/v1/hello", { headers: H })).headers()[
			"cache-control"
		],
	).toBe("no-store");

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
