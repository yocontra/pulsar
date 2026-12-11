import type { Page } from "@playwright/test";
import { expect, ready, test } from "./fixtures.ts";
import {
	copies,
	H,
	isPhone,
	mockPost,
	recordCopies,
	topPage,
} from "./helpers.ts";
import { contrastFailures } from "./ui-audit.ts";

const view = (page: Page) =>
	isPhone() ? topPage(page) : page.getByRole("main", { name: "Diagnostics" });
test.beforeEach(({ request }) => mockPost(request, "client-errors"));
test.afterEach(({ request }) =>
	mockPost(request, "diagnostics", { reset: true }),
);

test("client error note, peer timeout, problems-first copy, contrast, and 320px fit", async ({
	page,
	request,
}) => {
	await recordCopies(page);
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
	await mockPost(request, "diagnostics", {
		hold: { "mbp-a": 1200 },
		timeout: ["mbp-a"],
	});
	await ready(page);
	await page.evaluate(() => (location.hash = "#/diagnostics"));
	const v = view(page);
	await expect(v.locator('[data-machine="studio"]')).toContainText(
		"recent app load errors: 1 report(s); by build: abc123def456: 1",
	);
	await expect(v.locator('[data-machine="mbp-a"] .diag-error')).toContainText(
		"mbp-a did not answer within 35 s",
		{ timeout: 10_000 },
	);

	await mockPost(request, "diagnostics", { reset: true });
	await page.reload();
	await expect(v.locator(".diag-machine")).toHaveCount(4);
	await expect(v.getByRole("note", { name: "Version skew" })).toContainText(
		"newest 2.1.0",
	);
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
	expect(await copies(page)).toEqual(["pulsar setup --client pi"]);
	expect(await contrastFailures(page, ".diag *")).toEqual([]);

	if (isPhone()) {
		await page.setViewportSize({ width: 320, height: 640 });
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
	}
});
