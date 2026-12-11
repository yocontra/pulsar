import type { Page } from "@playwright/test";
import { expect, ready, test } from "./fixtures.ts";
import { H, isPhone, mockPost, topPage } from "./helpers.ts";
import { contrastFailures } from "./ui-audit.ts";

const view = (page: Page) =>
	isPhone() ? topPage(page) : page.getByRole("main", { name: "Diagnostics" });

test.beforeEach(async ({ request }) => {
	await mockPost(request, "client-errors");
});

test.afterEach(async ({ request }) => {
	await mockPost(request, "diagnostics", { reset: true });
});

test("app load errors appear as a note and peer checks stream or time out", async ({
	page,
	request,
}) => {
	await request.post("/api/v1/client-errors", {
		headers: H,
		data: {
			kind: "chunk",
			build: "abc123def456",
			urls: ["/_app/UsageView.Bx3k.js"],
			error: {
				name: "TypeError",
				message: "Importing a module script failed.",
			},
			sw: {
				controller: "abc123def456",
				state: "active",
				caches: [],
				failed: [],
			},
			online: true,
			standalone: true,
			ua: "iPhone",
			route: "/usage",
			reloaded: false,
			at: Date.now(),
		},
	});
	try {
		await mockPost(request, "diagnostics", {
			hold: { "mbp-a": 2000 },
			timeout: ["mbp-a"],
		});
		await ready(page);
		await page.evaluate(() => {
			location.hash = "#/diagnostics";
		});
		const v = view(page);
		const studio = v.locator('[data-machine="studio"]');
		const mbp = v.locator('[data-machine="mbp-a"]');
		await expect(studio.locator(".diag-health")).toHaveText("2 notes");
		await expect(studio).toContainText(
			"recent app load errors: 1 report(s); by build: abc123def456: 1",
		);
		await expect(mbp.getByRole("status")).toHaveText("Checking…");
		await expect(mbp.locator(".diag-error")).toContainText(
			"mbp-a did not answer within 35 s",
			{ timeout: 10_000 },
		);
		await expect(mbp.locator(".diag-health")).toHaveText("No report");
	} finally {
		await mockPost(request, "client-errors");
	}
});

test("machine checks, problems-first order, fix copy, version skew, and contrast", async ({
	page,
}) => {
	await page.addInitScript(() => {
		const w = window as unknown as { __copied: string[] };
		w.__copied = [];
		Object.defineProperty(navigator, "clipboard", {
			configurable: true,
			value: {
				writeText: async (t: string) => {
					w.__copied.push(t);
				},
			},
		});
	});
	await ready(page);
	await page.evaluate(() => {
		location.hash = "#/diagnostics";
	});
	const v = view(page);
	await expect(v.locator(".diag-machine")).toHaveCount(4);
	await expect(page.getByTestId("diag-checked")).toHaveText(
		/^Checked (now|\d+s ago)$/,
	);
	await expect(page.getByRole("button", { name: /check again/i })).toHaveCount(
		0,
	);
	await expect(v.getByRole("note", { name: "Version skew" })).toContainText(
		"newest 2.1.0",
	);

	await v.locator('[data-summary="desk"]').click();
	await expect(v.locator('[data-machine="desk"] h2')).toBeFocused();

	const mbp = v.locator('[data-machine="mbp-a"]');
	expect(
		await mbp
			.locator(".diag-check")
			.evaluateAll((els) => els.map((e) => e.getAttribute("data-level"))),
	).toEqual(["bad", "note", "note", "note"]);
	const pi = mbp.locator(".diag-check", { hasText: "pi: found" });
	await pi
		.getByRole("button", { name: "Copy pulsar setup --client pi" })
		.click();
	expect(
		await page.evaluate(
			() => (window as unknown as { __copied: string[] }).__copied,
		),
	).toEqual(["pulsar setup --client pi"]);

	await mbp.getByRole("button", { name: "1 check passed" }).click();
	await expect(mbp.locator('.diag-check[data-level="ok"]')).toHaveCount(1);
	expect(await contrastFailures(page, ".diag *")).toEqual([]);
	await page.emulateMedia({ colorScheme: "dark" });
	expect(await contrastFailures(page, ".diag *")).toEqual([]);
});

test("Settings and Cmd-K open Diagnostics", async ({ page }) => {
	await ready(page);
	if (isPhone()) {
		await page.evaluate(() => {
			location.hash = "#/settings";
		});
		await page.locator('[data-setting="diagnostics"]').tap();
		await expect(page).toHaveURL(/#\/diagnostics$/);
		await expect(view(page).locator(".diag-machine")).toHaveCount(4);
		return;
	}
	await page.getByRole("button", { name: "Settings", exact: true }).click();
	await page
		.locator('section[aria-labelledby="set-x-diagnostics"]')
		.getByRole("button", { name: "Open diagnostics" })
		.click();
	await expect(page).toHaveURL(/#\/diagnostics$/);
	await page
		.getByRole("navigation", { name: "Main" })
		.getByRole("button", { name: "Search", exact: true })
		.click();
	await page.getByRole("combobox", { name: "Search" }).fill("doctor");
	await page
		.getByRole("listbox", { name: "Results" })
		.getByRole("option", { name: /Diagnostics/ })
		.click();
	await expect(view(page).locator(".diag-machine")).toHaveCount(4);
});

test("nothing overflows a 320 px screen at 23 px text", async ({ page }) => {
	test.skip(!isPhone(), "phone only");
	await page.setViewportSize({ width: 320, height: 640 });
	await ready(page);
	await page.evaluate(() => {
		location.hash = "#/diagnostics";
	});
	const v = view(page);
	for (const name of ["10 checks passed", "1 check passed"])
		await v.getByRole("button", { name }).click();
	await expect(v.locator('.diag-check[data-level="ok"]')).toHaveCount(11);
	await page.evaluate(() =>
		document.documentElement.style.setProperty("font-size", "23px"),
	);
	expect(
		await v.evaluate((root) =>
			[...root.querySelectorAll<HTMLElement>(".diag *")]
				.filter((e) => !e.closest(".diag-sr"))
				.filter((e) => {
					const r = e.getBoundingClientRect();
					return r.width && (r.left < -0.5 || r.right > innerWidth + 0.5);
				})
				.map((e) => e.className || e.tagName),
		),
	).toEqual([]);
});
