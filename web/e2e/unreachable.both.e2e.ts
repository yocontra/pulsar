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

const settled = (page: Page) =>
	page.waitForFunction(
		() =>
			document.documentElement.hasAttribute("data-booted") &&
			((window as { __pulsarPrefetching?: number }).__pulsarPrefetching ??
				0) === 0,
	);

function excuseCutRequests(errors: string[]) {
	errors.splice(
		0,
		errors.length,
		...errors.filter(
			(e) =>
				!/Failed to load resource|dynamically imported module|module script failed|Unable to preload|net::ERR_|EventSource/.test(
					e,
				),
		),
	);
}

const loadReports = (request: APIRequestContext) =>
	apiGet<{ report: { kind: string } }[]>(
		request,
		"/api/v1/__mock/client-errors",
	);

const cfg = (page: Page) =>
	isPhone()
		? {
				title: "Can't Reach studio",
				body: "Check that the Tailscale app is on, then try again.",
				openLazy: () => page.getByTestId("tab-usage").click(),
				lazyShown: () => topPage(page).getByTestId("usage-total"),
				home: () => page.getByTestId("tab-usage"),
			}
		: {
				title: "Can't reach studio",
				body: "Check that Tailscale is on, then try again.",
				openLazy: () =>
					page.evaluate(() => {
						location.hash = "#/usage";
					}),
				lazyShown: () => page.getByRole("main", { name: "Usage" }),
				home: () => page.locator("#filter"),
			};

test.describe("the daemon unreachable under an open app", () => {
	test("chunk unreachable recovers on reconnect and reports", async ({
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
		await expect(
			page.getByText(o.title, { exact: true }).first(),
		).toBeVisible();
		await expect(page.getByText(o.body).first()).toBeVisible();
		expect(seen).toEqual({ loads: 0, failed: false });

		await backOnTailnet(page);
		await expect(o.lazyShown()).toBeVisible();
		expect(seen).toEqual({ loads: 1, failed: false });
		await expect
			.poll(async () => (await loadReports(request)).map((r) => r.report.kind))
			.toContain("chunk");
		excuseCutRequests(errors);
	});

	test("offline boot and SSE disconnect recover cleanly", async ({
		page,
		request,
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
		await expect(screen).toContainText(o.title, { useInnerText: true });
		await backOnTailnet(page);
		await expect(o.home()).toBeVisible();
		expect(seen).toEqual({ loads: 2, failed: false });

		await settled(page);
		await o.openLazy();
		await expect(o.lazyShown()).toBeVisible();
		await goOffTailnet(page, false);
		await mockPost(request, "restart");
		await expect(
			page.getByText(o.title, { exact: true }).first(),
		).toBeVisible();
		await backOnTailnet(page);
		await expect(o.lazyShown()).toBeVisible();
		await expect(page.getByText(o.title, { exact: true })).toHaveCount(0);
		excuseCutRequests(errors);
	});
});
