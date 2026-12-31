import type { Page } from "@playwright/test";
import { current, resetBuild, serve, stageBuild } from "./builds.ts";
import { agentId, expect, test } from "./fixtures.ts";
import { apiGet, mockPost, openAgent } from "./helpers.ts";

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

	for (const phone of [false, true])
		test(`cold reload from the service worker keeps saved conversation and queued sends offline (${phone ? "phone" : "desktop"})`, async ({
			page,
			context,
			request,
			errors,
		}) => {
			if (phone) await page.setViewportSize({ width: 375, height: 812 });
			await openAgent(page, request, "name=codex@apparish");
			await expect(page.locator(".ds-turn .ds-prose").last()).toBeVisible();
			await controlled(page);
			await expect
				.poll(() => page.evaluate(async () => !!(await caches.match("/"))))
				.toBe(true);
			const input = page.locator(".composer-input").last();
			await (await context.newCDPSession(page)).send(
				"Network.clearBrowserCache",
			);
			await context.setOffline(true);
			try {
				await expect(page.locator(".offline-notice")).toBeVisible();
				await input.fill("Saved while offline");
				await page.locator(".composer .send-btn").last().click();
				await expect(input).toHaveValue("");
				await page.reload({ waitUntil: "domcontentloaded" });
				await expect(page.locator(".offline-notice")).toBeVisible();
				await expect(page.locator(".ds-turn .ds-prose").last()).toBeVisible();
				await expect(
					page.getByRole("region", { name: "Device outbox" }).last(),
				).toContainText("Saved while offline");
			} finally {
				await context.setOffline(false);
			}
			await expect(page.locator(".offline-notice")).toHaveCount(0, {
				timeout: 15000,
			});
			await expect(
				page.getByRole("region", { name: "Device outbox" }),
			).toHaveCount(0, { timeout: 15000 });
			allow(errors, /ERR_INTERNET_DISCONNECTED|ERR_NETWORK_CHANGED/);
		});

	test("upgrades the legacy worker, serves the cached shell, and offers a reload on restart", async ({
		page,
		request,
		errors,
	}) => {
		test.setTimeout(60_000);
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
		// The cache appears when install starts; the shell is stored last, and
		// only then does the new worker take over navigations.
		await expect
			.poll(
				() =>
					page.evaluate(async (name) => {
						const reg = await navigator.serviceWorker.getRegistration();
						const shell = (await caches.has(name))
							? await (await caches.open(name)).match("/")
							: undefined;
						return (
							!!shell &&
							!reg?.installing &&
							!reg?.waiting &&
							reg?.active?.state === "activated"
						);
					}, `pulsar-shell-${a.build}`),
				{ timeout: 15_000 },
			)
			.toBe(true);

		await serve(request, { htmlDelayMs: 6_000, webBuild: "none" });
		const t0 = Date.now();
		await page.reload();
		await expect(app(page)).toBeVisible();
		expect(Date.now() - t0).toBeLessThan(5_000);

		// An idle app stages the new build and offers Reload; it never
		// replaces the open document on its own.
		await serve(request);
		const toast = page.locator("[data-sonner-toast]", {
			hasText: "Pulsar updated",
		});
		// The page sees a restart only when its event stream was already open.
		await expect(async () => {
			await mockPost(request, "restart");
			await expect(toast).toBeVisible({ timeout: 6_000 });
		}).toPass({ timeout: 25_000 });
		await toast.getByRole("button", { name: "Reload" }).click();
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

for (const offline of [false, true])
	test(`a failed chunk does not reload over unsaved text (${offline ? "after an outage" : "daemon reachable"})`, async ({
		page,
		request,
		errors,
	}) => {
		const id = await agentId(request, "fixture=blocks");
		await page.goto(`/#/file/${encodeURIComponent(id)}?path=README.md`);
		await page.getByRole("button", { name: "Edit", exact: true }).click();
		const editor = page.getByRole("textbox", { name: /^Edit/ });
		await editor.fill("my unsaved text");
		let probes = 0;
		await page.route("**/api/v1/hello", (r) =>
			++probes === 1 && offline ? r.abort("failed") : r.continue(),
		);
		await page.evaluate(() => {
			(window as { __same?: boolean }).__same = true;
			void import(`${location.origin}/_app/missing.js`);
		});
		await expect
			.poll(() => probes, { timeout: 10_000 })
			.toBeGreaterThanOrEqual(offline ? 2 : 1);
		await page.waitForTimeout(2500);
		const same = () =>
			page.evaluate(() => (window as { __same?: boolean }).__same === true);
		expect(await same()).toBe(true);
		await expect(editor).toHaveValue("my unsaved text");
		// The browser asks before it closes a page with unsaved text.
		await page.getByRole("button", { name: "Cancel", exact: true }).click();
		if (offline) {
			// Without the text, the reload it was waiting for goes ahead.
			const reloaded = page.waitForEvent("load");
			await page.evaluate(() => dispatchEvent(new Event("online")));
			await reloaded;
			expect(await same()).toBe(false);
		}
		allow(errors, DOWNLOAD_ERRORS);
	});

test("a failed chunk does not reload over a draft that cannot be saved", async ({
	page,
	request,
	errors,
}) => {
	await openAgent(page, request, "fixture=blocks", { session: true });
	await page.evaluate(() => {
		(window as { __same?: boolean }).__same = true;
		const set = Storage.prototype.setItem;
		Storage.prototype.setItem = function (key, value) {
			// Full: the short stamp of the reload still fits, the draft does not.
			if (value.length > 40) throw new DOMException("QuotaExceededError");
			set.call(this, key, value);
		};
	});
	const box = page.locator(".composer textarea").last();
	await box.fill("my unsaved draft");
	const probed = page.waitForResponse("**/api/v1/hello");
	await page.evaluate(() => void import(`${location.origin}/_app/missing.js`));
	await probed;
	await page.waitForTimeout(2500);
	expect(
		await page.evaluate(() => (window as { __same?: boolean }).__same),
	).toBe(true);
	await expect(box).toHaveValue("my unsaved draft");
	allow(errors, DOWNLOAD_ERRORS);
});

test("a navigation that keeps the page does not stop the chunk recovery", async ({
	page,
	errors,
}) => {
	await page.goto("/");
	await expect(app(page)).toBeVisible();
	await page.route("**/no-content", (r) => r.fulfill({ status: 204 }));
	await page.evaluate(() => {
		addEventListener("beforeunload", () => {
			(window as { __left?: boolean }).__left = true;
		});
		location.href = "/no-content";
	});
	await expect
		.poll(() => page.evaluate(() => (window as { __left?: boolean }).__left))
		.toBe(true);
	await page.waitForTimeout(3500);
	const reloaded = page.waitForEvent("load", { timeout: 10_000 });
	await page.evaluate(() => void import(`${location.origin}/_app/missing.js`));
	await reloaded;
	await expect(app(page)).toBeVisible();
	allow(errors, DOWNLOAD_ERRORS);
});
