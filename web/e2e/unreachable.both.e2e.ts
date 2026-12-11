/**
 * The daemon unreachable under an open app (the phone off Tailscale): the
 * shell and its loaded chunks keep running, every request to the machine
 * fails. A screen whose chunk did not load, or an event stream that can't
 * reconnect, says "Can't reach studio" (never "Importing a module script
 * failed"), waits without reloading, and comes back by itself into the
 * same screen once the machine answers.
 */
import type { APIRequestContext, Page } from "@playwright/test";
import { expect, test } from "./fixtures.ts";
import { apiGet, isPhone, mockPost, topPage } from "./helpers.ts";

async function goOffTailnet(page: Page, chunks: boolean | RegExp = true) {
	await page.route("**/api/v1/**", (r) => r.abort("failed"));
	if (chunks)
		await page.route(chunks === true ? "**/_app/**" : chunks, (r) =>
			r.abort("failed"),
		);
}

async function backOnTailnet(page: Page) {
	await page.unrouteAll();
	await page.evaluate(() => dispatchEvent(new Event("online")));
}

async function watch(page: Page) {
	const seen = { loads: 0, failed: false };
	page.on("load", () => seen.loads++);
	await page.exposeFunction("__sawFailure", () => {
		seen.failed = true;
	});
	const observe = () =>
		new MutationObserver(() => {
			if (
				document.querySelector("#boot-error:not([hidden])") ||
				[...document.querySelectorAll(".st-fail")].some((e) =>
					/didn't load/.test(e.textContent ?? ""),
				)
			)
				(window as unknown as { __sawFailure: () => void }).__sawFailure();
		}).observe(document, {
			childList: true,
			subtree: true,
			attributes: true,
			characterData: true,
		});
	await page.addInitScript(observe);
	await page.evaluate(observe);
	return seen;
}

async function settled(page: Page) {
	await page.waitForFunction(
		() =>
			document.documentElement.hasAttribute("data-booted") &&
			((window as { __pulsarPrefetching?: number }).__pulsarPrefetching ??
				0) === 0,
	);
}

function excuseCutRequests(errors: string[]) {
	const keep = errors.filter(
		(e) =>
			!/Failed to load resource|dynamically imported module|module script failed|Unable to preload|net::ERR_|EventSource/.test(
				e,
			),
	);
	errors.splice(0, errors.length, ...keep);
}

const loadReports = (request: APIRequestContext) =>
	apiGet<{ report: { kind: string } }[]>(
		request,
		"/api/v1/__mock/client-errors",
	);

function cfg(page: Page) {
	if (isPhone()) {
		return {
			title: "Can't Reach studio",
			body: "Check that the Tailscale app is on, then try again.",
			openLazy: () => page.getByTestId("tab-usage").click(),
			lazyShown: () => topPage(page).getByTestId("usage-total"),
			home: () => page.getByTestId("tab-usage"),
		};
	}
	return {
		title: "Can't reach studio",
		body: "Check that Tailscale is on, then try again.",
		openLazy: () =>
			page.evaluate(() => {
				location.hash = "#/usage";
			}),
		lazyShown: () => page.getByRole("main", { name: "Usage" }),
		home: () => page.locator("#filter"),
	};
}

test.describe("the daemon unreachable under an open app", () => {
	test("a screen whose chunk can't load says the machine is unreachable, then recovers by itself", async ({
		page,
		request,
		errors,
	}) => {
		const o = cfg(page);
		await mockPost(request, "client-errors");
		await page.goto("/");
		await expect(o.home()).toBeVisible();
		await settled(page);
		const seen = await watch(page);

		await goOffTailnet(page);
		await o.openLazy();
		const off = page.getByText(o.title, { exact: true }).first();
		await expect(off).toBeVisible();
		await expect(page.getByText(o.body).first()).toBeVisible();
		await expect
			.poll(() =>
				page.evaluate(() =>
					(
						JSON.parse(
							sessionStorage.getItem("pulsar:load-errors") || "[]",
						) as string[]
					).map((b) => JSON.parse(b).kind),
				),
			)
			.toContain("chunk");
		expect(seen).toEqual({ loads: 0, failed: false });

		await backOnTailnet(page);
		await expect(o.lazyShown()).toBeVisible();
		expect(seen).toEqual({ loads: 1, failed: false });
		await expect
			.poll(async () => (await loadReports(request)).map((r) => r.report.kind))
			.toContain("chunk");
		excuseCutRequests(errors);
	});

	test("an app that can't load at all says the machine is unreachable, then starts by itself", async ({
		page,
		errors,
	}) => {
		const o = cfg(page);
		await page.goto("/");
		await expect(o.home()).toBeVisible();
		const seen = await watch(page);

		await goOffTailnet(page, /\/_app\/.*\.js$/);
		await page.reload();
		const screen = page
			.locator("#boot-offline:not([hidden]), .st-fail")
			.first();
		await expect(screen).toBeVisible();
		await expect(screen).toContainText(o.title, { useInnerText: true });
		await expect(screen).toContainText(o.body, { useInnerText: true });

		await backOnTailnet(page);
		await expect(o.home()).toBeVisible();
		expect(seen).toEqual({ loads: 2, failed: false });
		excuseCutRequests(errors);
	});

	test("an event stream that can't reconnect says the machine is unreachable, then recovers by itself", async ({
		page,
		request,
		errors,
	}) => {
		const o = cfg(page);
		await page.goto("/");
		await expect(o.home()).toBeVisible();
		await settled(page);
		await o.openLazy();
		await expect(o.lazyShown()).toBeVisible();
		const seen = await watch(page);

		await goOffTailnet(page, false);
		await mockPost(request, "restart");
		await expect(
			page.getByText(o.title, { exact: true }).first(),
		).toBeVisible();
		await expect(page.getByText(o.body).first()).toBeVisible();

		await backOnTailnet(page);
		await expect(o.lazyShown()).toBeVisible();
		await expect(page.getByText(o.title, { exact: true })).toHaveCount(0);
		expect(seen).toEqual({ loads: 0, failed: false });
		excuseCutRequests(errors);
	});
});
