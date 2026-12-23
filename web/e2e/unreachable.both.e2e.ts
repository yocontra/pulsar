import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures.ts";
import { apiGet, isPhone, mockPost, topPage } from "./helpers.ts";

const goOffTailnet = async (page: Page, chunks = true) => {
	await page.route("**/api/v1/**", (r) => r.abort("failed"));
	if (chunks) await page.route("**/_app/**", (r) => r.abort("failed"));
};
const backOnTailnet = async (page: Page) => {
	await page.unrouteAll();
	await page.evaluate(() => dispatchEvent(new Event("online")));
};
const settled = (page: Page) =>
	page.waitForFunction(
		() =>
			document.documentElement.hasAttribute("data-booted") &&
			((window as { __pulsarPrefetching?: number }).__pulsarPrefetching ??
				0) === 0,
	);

const cfg = (page: Page) =>
	isPhone()
		? {
				title: "Can't Reach studio",
				body: "Check that the Tailscale app is on, then try again.",
				openLazy: () =>
					page.evaluate(() =>
						document
							.querySelector<HTMLElement>('[data-testid="open-usage"]')
							?.click(),
					),
				lazyShown: () => topPage(page).getByTestId("usage-total"),
				home: () => page.getByTestId("open-usage"),
			}
		: {
				title: "Can't reach studio",
				body: "Check that Tailscale is on, then try again.",
				openLazy: () => page.evaluate(() => (location.hash = "#/usage")),
				lazyShown: () => page.getByRole("main", { name: "Usage" }),
				home: () => page.locator("#filter"),
			};

test("chunk unreachable and SSE disconnect recover on reconnect without reload", async ({
	page,
	request,
	errors,
}) => {
	const o = cfg(page);
	await mockPost(request, "client-errors");
	await page.goto("/");
	await expect(o.home()).toBeVisible();
	await settled(page);

	let loads = 0;
	page.on("load", () => loads++);
	await goOffTailnet(page);
	await o.openLazy();
	await expect(page.getByText(o.title, { exact: true }).first()).toBeVisible();
	await expect(page.getByText(o.body).first()).toBeVisible();
	expect(loads).toBe(0);
	await backOnTailnet(page);
	await expect(o.lazyShown()).toBeVisible();
	await expect
		.poll(async () =>
			(
				await apiGet<{ report: { kind: string } }[]>(
					request,
					"/api/v1/__mock/client-errors",
				)
			).map((r) => r.report.kind),
		)
		.toContain("chunk");

	// Once the app has loaded, losing the stream keeps the saved data on screen
	// under an offline notice instead of the full-screen error.
	await settled(page);
	loads = 0;
	await goOffTailnet(page, false);
	await mockPost(request, "restart");
	const notice = page.getByRole("status").filter({
		hasText: /Offline · (Showing saved data|Saved data from)/,
	});
	await expect(notice).toBeVisible();
	await expect(o.lazyShown()).toBeVisible();
	await expect(page.getByText(o.title, { exact: true })).toHaveCount(0);
	await backOnTailnet(page);
	await expect(notice).toHaveCount(0);
	expect(loads).toBe(0);
	errors.splice(
		0,
		errors.length,
		...errors.filter(
			(e) =>
				!/Failed to load resource|dynamically imported module|Unable to preload|net::ERR_|EventSource/.test(
					e,
				),
		),
	);
});
