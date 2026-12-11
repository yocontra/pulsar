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

test("app load errors appear as note and peer checks stream or time out", async ({
	page,
	request,
}) => {
	await request.post("/api/v1/client-errors", {
		headers: H,
		data: {
			kind: "chunk",
			build: "abc123def456",
			urls: ["/_app/UsageView.Bx3k.js"],
			error: { name: "TypeError", message: "Importing failed." },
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
		await page.evaluate(() => (location.hash = "#/diagnostics"));
		const v = view(page);
		await expect(v.locator('[data-machine="studio"] .diag-health')).toHaveText(
			"2 notes",
		);
		await expect(v.locator('[data-machine="studio"]')).toContainText(
			"recent app load errors: 1 report(s); by build: abc123def456: 1",
		);
		await expect(
			v.locator('[data-machine="mbp-a"]').getByRole("status"),
		).toHaveText("Checking…");
		await expect(v.locator('[data-machine="mbp-a"] .diag-error')).toContainText(
			"mbp-a did not answer within 35 s",
			{ timeout: 10_000 },
		);
	} finally {
		await mockPost(request, "client-errors");
	}
});

test("machine checks, problems-first order, copy, contrast, entry points, and 320px fit", async ({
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
	await page.evaluate(() => (location.hash = "#/diagnostics"));
	const v = view(page);
	await expect(v.locator(".diag-machine")).toHaveCount(4);
	await expect(page.getByTestId("diag-checked")).toHaveText(
		/^Checked (now|\d+s ago)$/,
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
	await mbp
		.locator(".diag-check", { hasText: "pi: found" })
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

	if (isPhone()) {
		await page.setViewportSize({ width: 320, height: 640 });
		await page.evaluate(() => (location.hash = "#/settings"));
		await page.locator('[data-setting="diagnostics"]').tap();
		await expect(page).toHaveURL(/#\/diagnostics$/);
		await page.evaluate(() =>
			document.documentElement.style.setProperty("font-size", "23px"),
		);
		expect(
			await v.evaluate(
				(r) =>
					[...r.querySelectorAll<HTMLElement>(".diag *")].filter(
						(e) =>
							!e.closest(".diag-sr") &&
							e.getBoundingClientRect().width &&
							(e.getBoundingClientRect().left < -0.5 ||
								e.getBoundingClientRect().right > innerWidth + 0.5),
					).length,
			),
		).toBe(0);
	} else {
		await page.getByRole("button", { name: "Settings", exact: true }).click();
		await page
			.locator('section[aria-labelledby="set-x-diagnostics"]')
			.getByRole("button", { name: "Open diagnostics" })
			.click();
		await expect(page).toHaveURL(/#\/diagnostics$/);
	}
});
