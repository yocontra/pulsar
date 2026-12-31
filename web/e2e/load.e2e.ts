import type { Browser } from "@e2e-dev/web";
import { current, DIST, resetBuild, serve, stageBuild } from "./builds.ts";
import {
	agentId,
	allowError,
	describe,
	expect,
	test,
	testWithSw,
} from "./fixtures.ts";
import {
	apiGet,
	isPhone,
	mockPost,
	openAgent,
	openComposer,
} from "./helpers.ts";

test.afterEach(resetBuild);
testWithSw.afterEach(resetBuild);

const appNode = (browser: Browser) => browser.locator('[data-node="m:studio"]');
const DOWNLOAD_ERRORS =
	/Failed to load resource|dynamically imported module|Unable to preload|Failed to fetch|ERR_FAILED/;
const controlled = (browser: Browser) =>
	browser.evaluate(async () => {
		await navigator.serviceWorker.ready;
		if (!navigator.serviceWorker.controller)
			await new Promise((ok) =>
				navigator.serviceWorker.addEventListener("controllerchange", ok, {
					once: true,
				}),
			);
		return null;
	});

describe("first load & chunk recovery", () => {
	test("slow network shows loading screen, and chunk failures recover or show Retry", async ({
		browser,
		screen,
		errors,
	}) => {
		test.setTimeout(90_000);
		let slow = true;
		await browser.route("**/_app/*.js", async (r) => {
			if (slow) await new Promise((ok) => setTimeout(ok, 200));
			await r.continue().catch(() => {});
		});
		await browser.goto("/");
		await expect(appNode(browser)).toBeVisible({ timeout: 60_000 });
		slow = false;
		await browser.unrouteAll();

		let lazyReqs = 0;
		await browser.route(/\/_app\/DesktopApp\.[^/]+\.js$/, (r) =>
			lazyReqs++ === 0 ? r.abort() : r.continue(),
		);
		await browser.goto("/");
		await expect(appNode(browser)).toBeVisible();
		expect(lazyReqs).toBe(2);
		await browser.unrouteAll();

		let failing = true;
		await browser.route(/\/_app\/index\.astro_[^/]+\.js$/, (r) =>
			failing ? r.fulfill({ status: 503, body: "busy" }) : r.continue(),
		);
		await browser.goto("/");
		await expect(screen.getByText("Pulsar didn't load")).toBeVisible();
		failing = false;
		await screen.getByRole("button", { name: "Retry" }).click();
		await expect(appNode(browser)).toBeVisible();
		await expect(browser.locator("#boot-error")).toBeHidden();
		allowError(errors, DOWNLOAD_ERRORS);
	});

	test("after a deploy an open app loads old lazy screens", async ({
		browser,
		screen,
		request,
	}) => {
		const a = stageBuild();
		await serve(request, { root: a.root, webBuild: "none" });
		await browser.goto("/");
		await expect(appNode(browser)).toBeVisible();
		await serve(request, { previous: [a.root], webBuild: "none" });
		await browser.evaluate(() => {
			location.hash = "#/usage";
			return null;
		});
		await expect(screen.getByRole("main", { name: "Usage" })).toBeVisible();
		expect(
			await browser.evaluate<string | null>(
				() =>
					document
						.querySelector('script[type="module"]')
						?.getAttribute("src") ?? null,
			),
		).toBe(a.entry);
	});

	test("chunk load error report copies client diagnostics", async ({
		browser,
		screen,
		request,
		errors,
	}) => {
		await mockPost(request, "client-errors");
		await browser.route(/\/_app\/UsageView\.[^/]+\.js$/, (r) =>
			r.fulfill({ status: 404, body: "gone" }),
		);
		await browser.goto("/");
		await browser.evaluate(() => {
			location.hash = "#/usage";
			return null;
		});
		await expect(browser.locator(".st-fail .st-load-code")).toHaveText(
			/^CHUNK-(TypeError|LoadError) · UsageView\.[^ ]+\.js$/,
		);
		await expect
			.poll(
				async () =>
					(await apiGet<unknown[]>(request, "/api/v1/__mock/client-errors"))
						.length,
			)
			.toBeGreaterThanOrEqual(1);
		await screen.getByRole("button", { name: "Copy details" }).click();
		expect(
			JSON.parse(
				await browser.evaluate<string>(() => navigator.clipboard.readText()),
			),
		).toMatchObject({ kind: "chunk", build: current().build });
		await mockPost(request, "client-errors");
		allowError(errors, DOWNLOAD_ERRORS);
	});

	test("a failed chunk does not reload over unsaved text", async ({
		browser,
		screen,
		request,
		errors,
	}) => {
		const id = await agentId(request, "fixture=blocks");
		await browser.goto(`/#/file/${encodeURIComponent(id)}?path=README.md`);
		await screen.getByRole("button", { name: "Edit" }).click();
		const editor = screen.getByRole("textbox", { name: /^Edit/ });
		await editor.fill("my unsaved text");
		let probes = 0;
		await browser.route("**/api/v1/hello", (r) => {
			probes++;
			return r.continue();
		});
		await browser.evaluate(() => {
			(window as { __same?: boolean }).__same = true;
			void import(`${location.origin}/_app/missing.js`);
			return null;
		});
		await expect
			.poll(() => probes, { timeout: 10_000 })
			.toBeGreaterThanOrEqual(1);
		expect(
			await browser.evaluate<boolean>(
				() => (window as { __same?: boolean }).__same === true,
			),
		).toBe(true);
		await expect(editor).toHaveValue("my unsaved text");
		// Dismiss the unsaved edit so closing the page does not prompt.
		await screen.getByRole("button", { name: "Cancel" }).click();
		allowError(errors, DOWNLOAD_ERRORS);
	});

	test("an update while typing shows the Reload prompt and keeps the draft", async ({
		browser,
		screen,
		request,
	}) => {
		test.slow();
		const composer = await openComposer(browser, request, "name=apparish-auth");
		const input = browser.locator(".composer .composer-input").last();
		const toast = browser
			.locator("[data-sonner-toast]")
			.filter({ hasText: "Pulsar updated" });
		await input.fill("still typ");
		const next = stageBuild();
		await browser.evaluate(() => {
			(window as { __beforeUpdate?: boolean }).__beforeUpdate = true;
			return null;
		});
		await serve(request, { root: next.root, previous: [DIST] });
		await mockPost(request, "restart");
		await expect
			.poll(
				async () => {
					if (await toast.isVisible()) return true;
					await input.press("i");
					return toast.isVisible();
				},
				{ timeout: 25_000, intervals: [500] },
			)
			.toBe(true);
		expect(
			await browser.evaluate<boolean>(
				() => (window as { __beforeUpdate?: boolean }).__beforeUpdate === true,
			),
		).toBe(true);
		const typed = await input.inputValue();
		const reload = toast.getByRole("button", { name: "Reload" });
		await ((await isPhone(browser)) ? reload.tap() : reload.click());
		await expect
			.poll(
				() =>
					browser
						.evaluate<boolean>(
							() =>
								(window as { __beforeUpdate?: boolean }).__beforeUpdate ===
								true,
						)
						.catch(() => false),
				{ timeout: 20_000 },
			)
			.toBe(false);
		await expect
			.poll(() =>
				browser
					.evaluate<string | null>(
						() =>
							document
								.querySelector('meta[name="pulsar-build"]')
								?.getAttribute("content") ?? null,
					)
					.catch(() => null),
			)
			.toBe(next.build);
		await expect(
			browser.locator(".composer .composer-input").last(),
		).toHaveValue(typed);
		void composer;
		void screen;
	});
});

testWithSw.describe("service worker updates", () => {
	testWithSw(
		"cold reload from the service worker keeps saved conversation and queued sends offline",
		async ({ browser, screen, request, errors }) => {
			testWithSw.setTimeout(60_000);
			await openAgent(browser, request, "name=codex@apparish");
			await expect(browser.locator(".ds-turn .ds-prose").last()).toBeVisible();
			await controlled(browser);
			await expect
				.poll(() =>
					browser.evaluate<boolean>(async () => !!(await caches.match("/"))),
				)
				.toBe(true);
			const input = browser.locator(".composer-input").last();
			await browser.setNetwork("offline");
			try {
				await expect(browser.locator(".offline-notice")).toBeVisible();
				await input.fill("Saved while offline");
				await browser.locator(".composer .send-btn").last().click();
				await expect(input).toHaveValue("");
				await browser.reload();
				await expect(browser.locator(".offline-notice")).toBeVisible();
				await expect(
					browser.locator(".ds-turn .ds-prose").last(),
				).toBeVisible();
				await expect(
					screen.getByRole("region", { name: "Device outbox" }).last(),
				).toContainText("Saved while offline");
			} finally {
				await browser.setNetwork("online");
			}
			await expect(browser.locator(".offline-notice")).toHaveCount(0, {
				timeout: 15000,
			});
			await expect(
				screen.getByRole("region", { name: "Device outbox" }),
			).toHaveCount(0, { timeout: 15000 });
			allowError(
				errors,
				/ERR_INTERNET_DISCONNECTED|ERR_NETWORK_CHANGED|Failed to fetch/,
			);
		},
	);

	testWithSw(
		"upgrades the legacy worker and serves the cached shell",
		async ({ browser, request, errors }) => {
			testWithSw.setTimeout(60_000);
			const old = stageBuild({ legacySw: true });
			await serve(request, { root: old.root, webBuild: "none" });
			await browser.goto("/");
			await controlled(browser);
			expect(await browser.evaluate<string[]>(() => caches.keys())).toEqual([
				"pulsar-shell-v2",
			]);

			const a = stageBuild();
			await serve(request, { root: a.root, webBuild: "none" });
			await browser.reload();
			await controlled(browser);
			await expect
				.poll(
					() =>
						browser.evaluate<boolean, string>(async (name) => {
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
			await browser.reload();
			await expect(appNode(browser)).toBeVisible();
			expect(Date.now() - t0).toBeLessThan(5_000);
			allowError(errors, DOWNLOAD_ERRORS);
		},
	);
});
