import { readdirSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import type { APIRequestContext, BrowserContext, Page } from "@playwright/test";
import { current, DIST, serve, stageBuild } from "./builds.ts";
import { expect, test } from "./fixtures.ts";
import { apiGet, H, mockPost } from "./helpers.ts";

const app = (page: Page) => page.locator('[data-node="m:studio"]');
const errorScreen = (page: Page) => page.locator("#boot-error");

function largestScript() {
	const dir = join(DIST, "_app");
	const [name] = readdirSync(dir)
		.filter((f) => f.endsWith(".js"))
		.sort((a, b) => statSync(join(dir, b)).size - statSync(join(dir, a)).size);
	return `/_app/${name}`;
}

function allow(errors: string[], re: RegExp) {
	const keep = errors.filter((e) => !re.test(e));
	errors.splice(0, errors.length, ...keep);
}
const DOWNLOAD_ERRORS =
	/Failed to load resource|dynamically imported module|Unable to preload/;

const usage = (page: Page) => page.getByRole("main", { name: "Usage" });
const screenFailed = (page: Page) => page.getByText("This screen didn't load");
const openUsage = (page: Page) =>
	page.evaluate(() => {
		location.hash = "#/usage";
	});
function countLoads(page: Page) {
	const n = { loads: 0 };
	page.on("load", () => n.loads++);
	return n;
}

const loadedEntry = (page: Page) =>
	page.evaluate(() =>
		document.querySelector('script[type="module"]')?.getAttribute("src"),
	);
const cacheNames = (page: Page) => page.evaluate(() => caches.keys());

async function controlled(page: Page) {
	await page.evaluate(async () => {
		await navigator.serviceWorker.ready;
		if (navigator.serviceWorker.controller) return;
		await new Promise((ok) =>
			navigator.serviceWorker.addEventListener("controllerchange", ok, {
				once: true,
			}),
		);
	});
}

async function throttle(context: BrowserContext, page: Page) {
	const cdp = await context.newCDPSession(page);
	await cdp.send("Network.enable");
	await cdp.send("Network.emulateNetworkConditions", {
		offline: false,
		latency: 400,
		downloadThroughput: 50_000,
		uploadThroughput: 50_000,
	});
}

test.describe("first load", () => {
	test("a slow network shows the loading screen, then the app", async ({
		page,
		context,
	}) => {
		test.setTimeout(90_000);
		await throttle(context, page);
		await page.goto("/", { waitUntil: "commit" });
		await expect(page.getByText("Loading pulsar")).toBeVisible({
			timeout: 15_000,
		});
		await expect(app(page)).toBeVisible({ timeout: 60_000 });
		await expect(errorScreen(page)).toBeHidden();
	});

	test("without JavaScript the shell still shows the loading screen", async ({
		browser,
	}) => {
		const context = await browser.newContext({ javaScriptEnabled: false });
		const page = await context.newPage();
		await page.goto("/");
		await expect(page.getByText("Loading pulsar")).toBeVisible();
		await context.close();
	});

	test("an entry chunk that fails once reloads by itself", async ({
		page,
		errors,
	}) => {
		let requests = 0;
		await page.route(/\/_app\/index\.astro_[^/]+\.js$/, (route) =>
			requests++ === 0
				? route.fulfill({ status: 503, body: "busy" })
				: route.continue(),
		);
		await page.goto("/");
		await expect(app(page)).toBeVisible();
		expect(requests).toBe(2);
		await expect(errorScreen(page)).toBeHidden();
		allow(errors, DOWNLOAD_ERRORS);
	});

	test("a lazy chunk that fails once reloads by itself", async ({
		page,
		errors,
	}) => {
		let requests = 0;
		await page.route(/\/_app\/DesktopApp\.[^/]+\.js$/, (route) =>
			requests++ === 0 ? route.abort("failed") : route.continue(),
		);
		await page.goto("/");
		await expect(app(page)).toBeVisible();
		expect(requests).toBe(2);
		await expect(errorScreen(page)).toBeHidden();
		allow(errors, DOWNLOAD_ERRORS);
	});

	test("a screen whose chunk fails once in a running app recovers by itself", async ({
		page,
		errors,
	}) => {
		let requests = 0;
		await page.route(/\/_app\/UsageView\.[^/]+\.js$/, (route) =>
			requests++ === 0 ? route.abort("failed") : route.continue(),
		);
		await page.goto("/");
		await expect(app(page)).toBeVisible();
		let failedShown = false;
		await page.exposeFunction("__sawFailure", () => {
			failedShown = true;
		});
		await page.addInitScript(() => {
			new MutationObserver(() => {
				if (document.querySelector(".st-fail"))
					(window as unknown as { __sawFailure: () => void }).__sawFailure();
			}).observe(document, { childList: true, subtree: true });
		});
		await page.evaluate(() => {
			new MutationObserver(() => {
				if (document.querySelector(".st-fail"))
					(window as unknown as { __sawFailure: () => void }).__sawFailure();
			}).observe(document, { childList: true, subtree: true });
		});
		const n = countLoads(page);
		await openUsage(page);
		await expect.poll(() => n.loads).toBe(1);
		await expect(usage(page)).toBeVisible();
		expect(n.loads).toBe(1);
		expect(requests).toBeGreaterThanOrEqual(2);
		expect(failedShown).toBe(false);
		allow(errors, DOWNLOAD_ERRORS);
	});

	test("an app error from a dynamic import does not reload, and a working app is never covered", async ({
		page,
	}) => {
		await page.goto("/");
		await expect(app(page)).toBeVisible();
		let navigations = 0;
		page.on("framenavigated", (f) => {
			if (f === page.mainFrame()) navigations++;
		});
		const preloadError = (message: string, name: string) =>
			page.evaluate(
				([message, name]) => {
					const e = new Event("vite:preloadError", { cancelable: true });
					Object.assign(e, { payload: new DOMException(message, name) });
					dispatchEvent(e);
				},
				[message, name] as const,
			);
		await preloadError("127.0.0.1 is an invalid domain", "SecurityError");
		await page.waitForTimeout(700);
		expect(navigations).toBe(0);
		await page.evaluate(() =>
			sessionStorage.setItem("pulsar:boot-retry", String(Date.now())),
		);
		await preloadError(
			"Failed to fetch dynamically imported module: /_app/x.js",
			"TypeError",
		);
		await page.waitForTimeout(700);
		expect(navigations).toBe(0);
		await expect(errorScreen(page)).toBeHidden();
		await expect(app(page)).toBeVisible();
	});

	test("a chunk that keeps failing shows the error screen; Retry recovers", async ({
		page,
		errors,
	}) => {
		let failing = true;
		let requests = 0;
		await page.route(/\/_app\/index\.astro_[^/]+\.js$/, (route) => {
			requests++;
			return failing
				? route.fulfill({ status: 503, body: "busy" })
				: route.continue();
		});
		await page.goto("/");
		await expect(errorScreen(page)).toBeVisible();
		await expect(page.getByText("pulsar didn't load")).toBeVisible();
		expect(requests).toBe(2);
		failing = false;
		await page.getByRole("button", { name: "Retry" }).click();
		await expect(app(page)).toBeVisible();
		await expect(errorScreen(page)).toBeHidden();
		allow(errors, DOWNLOAD_ERRORS);
	});
});

test.describe("after a deploy", () => {
	const NO_UPDATE = "none";

	test("an open app on the old build still loads its lazy screens", async ({
		page,
		request,
	}) => {
		const a = stageBuild();
		await serve(request, { root: a.root, webBuild: NO_UPDATE });
		await page.goto("/");
		await expect(app(page)).toBeVisible();
		await serve(request, { previous: [a.root], webBuild: NO_UPDATE });
		const n = countLoads(page);
		const fromA: number[] = [];
		page.on("response", (r) => {
			if (/\/_app\/UsageView\.[^/]+\.old\.js$/.test(r.url()))
				fromA.push(r.status());
		});
		await openUsage(page);
		await expect(usage(page)).toBeVisible();
		expect(fromA).toEqual([200]);
		expect(n.loads).toBe(0);
		expect(await loadedEntry(page)).toBe(a.entry);
		await expect(screenFailed(page)).toHaveCount(0);
		await expect(errorScreen(page)).toBeHidden();
	});
});

test.describe("service worker", () => {
	test.use({ serviceWorkers: "allow" });
	test.setTimeout(60_000);
	const NO_UPDATE = "none";

	test("a phone on the old pulsar-shell-v2 worker gets the current build", async ({
		page,
		request,
		errors,
	}) => {
		const old = stageBuild({ legacySw: true });
		await serve(request, { root: old.root, webBuild: NO_UPDATE });
		await page.goto("/");
		await expect(app(page)).toBeVisible();
		await controlled(page);
		await page.reload();
		await expect(app(page)).toBeVisible();
		expect(await cacheNames(page)).toEqual(["pulsar-shell-v2"]);

		await serve(request, { webBuild: NO_UPDATE });
		await page.reload();
		await expect(app(page)).toBeVisible();
		expect(await loadedEntry(page)).toBe(current().entry);
		await expect
			.poll(() => cacheNames(page), { timeout: 15_000 })
			.toEqual(["pulsar-shell-v2", `pulsar-shell-${current().build}`]);
		await page.reload();
		await expect(app(page)).toBeVisible();
		expect(await loadedEntry(page)).toBe(current().entry);
		allow(errors, DOWNLOAD_ERRORS);
	});

	test("a slow network gets the cached shell of the same build, then the deploy", async ({
		page,
		request,
		errors,
	}) => {
		const a = stageBuild();
		await serve(request, { root: a.root, webBuild: NO_UPDATE });
		await page.goto("/");
		await expect(app(page)).toBeVisible();
		await controlled(page);
		await expect
			.poll(() => cacheNames(page), { timeout: 15_000 })
			.toEqual([`pulsar-shell-${a.build}`]);

		await serve(request, { htmlDelayMs: 8_000, webBuild: NO_UPDATE });
		const t0 = Date.now();
		await page.reload();
		await expect(app(page)).toBeVisible();
		expect(Date.now() - t0).toBeLessThan(7_000);
		expect(await loadedEntry(page)).toBe(a.entry);

		await serve(request, { webBuild: NO_UPDATE });
		await page.reload();
		await expect(app(page)).toBeVisible();
		await expect
			.poll(
				async () => {
					await page.reload();
					return loadedEntry(page);
				},
				{ timeout: 15_000 },
			)
			.toBe(current().entry);
		await expect
			.poll(() => cacheNames(page), { timeout: 15_000 })
			.toEqual([`pulsar-shell-${a.build}`, `pulsar-shell-${current().build}`]);
		await expect(errorScreen(page)).toBeHidden();
		allow(errors, DOWNLOAD_ERRORS);
	});

	test("a cached shell whose asset is gone reloads from the network", async ({
		page,
		context,
		request,
		errors,
	}) => {
		const a = stageBuild();
		await serve(request, { root: a.root, webBuild: NO_UPDATE });
		await page.goto("/");
		await expect(app(page)).toBeVisible();
		await controlled(page);
		await expect
			.poll(() => cacheNames(page), { timeout: 15_000 })
			.toEqual([`pulsar-shell-${a.build}`]);
		await page.evaluate(async (name) => {
			const cache = await caches.open(name);
			for (const req of await cache.keys())
				if (/DesktopApp/.test(req.url)) await cache.delete(req);
		}, `pulsar-shell-${a.build}`);
		const cdp = await context.newCDPSession(page);
		await cdp.send("Network.clearBrowserCache");

		await serve(request, { htmlDelayMs: 4_000, webBuild: NO_UPDATE });
		await page.reload().catch((e: Error) => {
			if (!/ERR_ABORTED/.test(e.message)) throw e;
		});
		await expect(app(page)).toBeVisible({ timeout: 30_000 });
		expect(await loadedEntry(page)).toBe(current().entry);
		await expect(errorScreen(page)).toBeHidden();
		allow(errors, DOWNLOAD_ERRORS);
	});

	test("a cached shell of an older build loads its lazy screens from the cache", async ({
		page,
		request,
	}) => {
		const cdp = await page.context().newCDPSession(page);
		const { targetInfo } = await cdp.send("Target.getTargetInfo");
		let controller: string | undefined;
		cdp.on("ServiceWorker.workerVersionUpdated", ({ versions }) => {
			for (const version of versions) {
				if (
					version.status === "activated" &&
					version.controlledClients?.includes(targetInfo.targetId)
				)
					controller = version.versionId;
			}
		});
		await cdp.send("ServiceWorker.enable");
		const a = stageBuild();
		await serve(request, { root: a.root, webBuild: NO_UPDATE });
		await page.goto("/");
		await expect(app(page)).toBeVisible();
		await expect
			.poll(() => controller, {
				timeout: 30_000,
				message: "original worker controls the page",
			})
			.toBeDefined();
		const originalController = controller;
		await expect
			.poll(() => cacheNames(page), { timeout: 15_000 })
			.toEqual([`pulsar-shell-${a.build}`]);

		await serve(request, { htmlDelayMs: 8_000, webBuild: NO_UPDATE });
		await page.reload();
		await expect(app(page)).toBeVisible();
		expect(await loadedEntry(page)).toBe(a.entry);
		const n = countLoads(page);
		await openUsage(page);
		await expect(usage(page)).toBeVisible();

		await serve(request, { webBuild: NO_UPDATE });
		await cdp.send("ServiceWorker.updateRegistration", {
			scopeURL: new URL("/", page.url()).href,
		});
		await expect
			.poll(() => controller, {
				timeout: 30_000,
				message: "new worker controls the cached shell",
			})
			.not.toBe(originalController);
		await expect
			.poll(() => cacheNames(page), { timeout: 20_000 })
			.toEqual([`pulsar-shell-${a.build}`, `pulsar-shell-${current().build}`]);
		await page.evaluate(() => {
			location.hash = "#/diagnostics";
		});
		await expect(page.getByRole("main", { name: "Diagnostics" })).toBeVisible();
		expect(n.loads).toBe(0);
		expect(await loadedEntry(page)).toBe(a.entry);
		await expect(screenFailed(page)).toHaveCount(0);
		await expect(errorScreen(page)).toBeHidden();
	});

	test("an open app reloads itself into the new build after a daemon restart", async ({
		page,
		request,
		errors,
	}) => {
		const a = stageBuild();
		await serve(request, { root: a.root });
		await page.goto("/");
		await expect(app(page)).toBeVisible();
		await controlled(page);
		await expect
			.poll(() => cacheNames(page), { timeout: 15_000 })
			.toEqual([`pulsar-shell-${a.build}`]);

		await serve(request);
		await mockPost(request, "restart");
		await expect
			.poll(() => loadedEntry(page).catch(() => null), { timeout: 30_000 })
			.toBe(current().entry);
		await expect(app(page)).toBeVisible();
		await expect
			.poll(() => cacheNames(page).catch(() => []), { timeout: 15_000 })
			.toEqual([`pulsar-shell-${a.build}`, `pulsar-shell-${current().build}`]);
		await expect(page.locator("[data-sonner-toast]")).toHaveCount(0);
		allow(errors, DOWNLOAD_ERRORS);
	});
});

test("static headers: compressed, immutable /_app/, no-cache HTML and sw.js", async ({
	request,
}) => {
	const index = await request.get("/", {
		headers: { "Accept-Encoding": "gzip, br" },
	});
	const h = index.headers();
	expect(h["content-encoding"]).toBe("br");
	expect(h.vary).toBe("Accept-Encoding");
	expect(h["cache-control"]).toBe("no-cache");
	expect(h["content-security-policy"]).toContain("script-src 'self'");
	expect(await index.text()).toContain('<script src="/boot.js" defer>');

	const script = largestScript();
	const js = await request.get(script, {
		headers: { "Accept-Encoding": "gzip" },
	});
	expect(js.headers()["content-encoding"]).toBe("gzip");
	expect(js.headers()["cache-control"]).toBe(
		"public, max-age=31536000, immutable",
	);
	const etag = js.headers().etag!;
	const again = await request.get(script, {
		headers: { "Accept-Encoding": "gzip", "If-None-Match": etag },
	});
	expect(again.status()).toBe(304);

	for (const path of ["/sw.js", "/boot.js", "/manifest.webmanifest"])
		expect((await request.get(path)).headers()["cache-control"]).toBe(
			"no-cache",
		);
	const manifest = await (await request.get("/manifest.webmanifest")).json();
	expect([manifest.name, manifest.short_name]).toEqual(["Pulsar", "Pulsar"]);
	const html = await (await request.get("/")).text();
	expect(html).toContain('name="apple-mobile-web-app-title" content="Pulsar"');
	const sw = await (await request.get("/sw.js")).text();
	expect(sw).toContain(`const BUILD="${current().build}"`);
	expect(sw).not.toContain("__PULSAR_");
	expect(
		(await request.get("/_app/missing.js")).headers()["cache-control"] ?? "",
	).not.toContain("immutable");
	expect(
		(await request.get("/api/v1/hello", { headers: H })).headers()[
			"cache-control"
		],
	).toBe("no-store");
});

test.describe("load error reports", () => {
	interface Received {
		beacon: boolean;
		report: {
			kind: string;
			build: string;
			urls: string[];
			error: { name: string; message: string };
			sw: {
				controller: string | null;
				state: string;
				caches: string[];
				failed: string[];
			};
			online: boolean;
			standalone: boolean;
			ua: string;
			route: string;
			reloaded: boolean;
			at: number;
		};
	}
	const reports = (request: APIRequestContext) =>
		apiGet<Received[]>(request, "/api/v1/__mock/client-errors");
	const clear = async ({ request }: { request: APIRequestContext }) => {
		await mockPost(request, "client-errors");
	};
	test.beforeEach(clear);
	test.afterEach(clear);

	test("a screen whose chunk keeps failing reports it, before and after the reload; its screen shows the code and copies the details", async ({
		page,
		context,
		request,
		errors,
	}) => {
		await context.grantPermissions(["clipboard-read", "clipboard-write"]);
		await page.route(/\/_app\/UsageView\.[^/]+\.js$/, (route) =>
			route.fulfill({ status: 404, body: "gone" }),
		);
		await page.goto("/");
		await expect(app(page)).toBeVisible();
		const n = countLoads(page);
		await openUsage(page);
		await expect(screenFailed(page)).toBeVisible();
		expect(n.loads).toBe(1);
		const code = page.locator(".st-fail .st-load-code");
		await expect(code).toHaveText(
			/^CHUNK-(TypeError|LoadError) · UsageView\.[^ ]+\.js$/,
		);

		const kinds = async () =>
			(await reports(request))
				.map((r) => `${r.report.reloaded} ${r.report.error.name}`)
				.filter((x, i, all) => all.indexOf(x) === i)
				.sort();
		await expect
			.poll(async () => (await kinds()).filter((k) => k.startsWith("true")))
			.toEqual(["true LoadError", "true TypeError"]);
		expect((await kinds()).some((k) => k.startsWith("false"))).toBe(true);
		const got = await reports(request);
		expect(got.length).toBeLessThanOrEqual(6);
		for (const { report: r, beacon } of got) {
			expect(beacon).toBe(false);
			expect(r.kind).toBe("chunk");
			expect(r.build).toBe(current().build);
			expect(r.urls[0]).toMatch(/\/_app\/UsageView\.[^/]+\.js$/);
			expect(r.error.message).toMatch(
				/^Failed to fetch dynamically imported module: .*\/_app\/UsagePages\.|\/_app\/UsageView\./,
			);
			if (r.reloaded) expect(r.route).toBe("/usage");
			expect(r.online).toBe(true);
			expect(r.standalone).toBe(false);
			expect(r.ua).toContain("Chrome");
			expect(r.sw).toEqual({
				controller: null,
				state: "none",
				caches: [],
				failed: [],
			});
		}

		await page.getByRole("button", { name: "Copy details" }).click();
		await expect(page.getByRole("button", { name: "Copied" })).toBeVisible();
		const copied = JSON.parse(
			await page.evaluate(() => navigator.clipboard.readText()),
		);
		expect(copied).toMatchObject({
			kind: "chunk",
			build: current().build,
			route: "/usage",
			reloaded: true,
		});
		allow(errors, DOWNLOAD_ERRORS);
	});

	test("an entry that keeps failing reports it, and the error screen shows the code", async ({
		page,
		request,
		errors,
	}) => {
		await page.route(/\/_app\/index\.astro_[^/]+\.js$/, (route) =>
			route.fulfill({ status: 503, body: "busy" }),
		);
		await page.goto("/");
		await expect(errorScreen(page)).toBeVisible();
		await expect(page.locator("#boot-code")).toHaveText(
			/^BOOT-LoadError · index\.astro_[^ ]+\.js$/,
		);
		await expect(page.locator("#boot-copy")).toBeVisible();
		await expect.poll(async () => (await reports(request)).length).toBe(2);
		for (const { report: r } of await reports(request)) {
			expect(r.kind).toBe("boot");
			expect(r.build).toBe(current().build);
			expect(r.urls[0]).toMatch(/\/_app\/index\.astro_[^/]+\.js$/);
		}
		allow(errors, DOWNLOAD_ERRORS);
	});

	test.describe("service worker", () => {
		test.use({ serviceWorkers: "allow" });

		test("a worker that cannot install reports the file it could not cache", async ({
			page,
			request,
			errors,
		}) => {
			const a = stageBuild();
			const gone = readdirSync(join(a.root, "_app")).find((f) =>
				/^UsageView\.[^/]+\.old\.js$/.test(f),
			)!;
			rmSync(join(a.root, "_app", gone));
			await serve(request, { root: a.root, webBuild: "none" });
			await page.goto("/");
			await expect(app(page)).toBeVisible();
			await expect
				.poll(async () =>
					(await reports(request)).filter(
						(r) => r.report.kind === "sw-install",
					),
				)
				.toEqual(
					expect.arrayContaining([
						expect.objectContaining({
							report: expect.objectContaining({
								kind: "sw-install",
								build: a.build,
								urls: [`/_app/${gone}`],
								error: {
									name: "Error",
									message: `pulsar: could not cache /_app/${gone} (404)`,
								},
							}),
						}),
					]),
				);
			await expect
				.poll(async () =>
					(await reports(request)).some(
						(r) =>
							r.report.kind === "sw-install" &&
							r.report.error.name === "InstallError" &&
							r.report.build === a.build,
					),
				)
				.toBe(true);
			allow(errors, DOWNLOAD_ERRORS);
		});
	});
});
