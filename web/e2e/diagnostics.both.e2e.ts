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
// The phone has a list page and one page per machine; the desktop has one page.
const open = (page: Page, machine = "") =>
	page.evaluate(
		(h) => (location.hash = h),
		isPhone() && machine ? `#/diagnostics/${machine}` : "#/diagnostics",
	);
const listed = () => (isPhone() ? "[data-summary]" : ".diag-machine");
const outside = (page: Page) =>
	view(page).evaluate(
		(r) =>
			[...r.querySelectorAll<HTMLElement>(".diag *")].filter(
				(e) =>
					!e.closest(".diag-sr") &&
					// Konsta's tap ripple: a circle larger than its row, clipped by
					// the row. It stays after a tap that leaves the page.
					!e.matches(".k-touch-ripple-wave") &&
					e.getBoundingClientRect().width &&
					(e.getBoundingClientRect().left < -0.5 ||
						e.getBoundingClientRect().right > innerWidth + 0.5),
			).length,
	);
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
	await open(page, "studio");
	const v = view(page);
	await expect(v.locator('[data-machine="studio"]')).toContainText(
		"Recent app load errors: 1 report(s); by build: abc123def456: 1",
	);
	await open(page, "mbp-a");
	await expect(v.locator('[data-machine="mbp-a"] .diag-error')).toContainText(
		"mbp-a did not answer within 35 s",
		{ timeout: 10_000 },
	);

	await mockPost(request, "diagnostics", { reset: true });
	await page.reload();
	await open(page);
	await expect(v.locator(listed())).toHaveCount(4);
	// Problems come first, each group has its count, and one line covers
	// every machine with an older Pulsar.
	await expect(v.locator("[data-summary]").first()).toHaveAttribute(
		"data-summary",
		"mbp-a",
	);
	const skew = v.getByRole("note", { name: "Version skew" });
	await expect(skew).toContainText(
		"2 machines run an older Pulsar (newest 2.1.0).",
	);
	await skew.getByRole("button", { name: /^Show machines/ }).click();
	await expect(v.locator(listed())).toHaveCount(2);
	await skew.getByRole("button", { name: "Show all machines" }).click();
	await expect(v.locator(listed())).toHaveCount(4);
	await v.getByRole("searchbox", { name: "Filter machines" }).fill("STUD");
	await expect(v.locator("[data-summary]")).toHaveCount(1);
	await v.getByRole("searchbox", { name: "Filter machines" }).fill("");
	if (isPhone()) {
		await v.locator('[data-summary="mbp-a"]').click();
		await expect(page).toHaveURL(/#\/diagnostics\/mbp-a$/);
	}
	const mbp = v.locator('[data-machine="mbp-a"]');
	await expect(mbp.locator(".diag-check")).toHaveCount(4);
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
		expect(await outside(page)).toBe(0);
		await open(page);
		await expect(v.locator("[data-summary]")).toHaveCount(4);
		expect(await outside(page)).toBe(0);
	}
});

test("filters do not hide a healthy fleet or call an unfinished check healthy", async ({
	page,
}) => {
	let upgraded = false;
	let checking = false;
	await page.route(/\/api\/v1\/diagnostics(\/|\?|$)/, async (route) => {
		const res = await route.fetch();
		const text = (await res.text()).replace(
			/"version":"(?:1\.9\.2|2\.0\.3)"/g,
			upgraded ? '"version":"2.1.0"' : "$&",
		);
		await route.fulfill({ response: res, body: text });
	});
	await ready(page);
	await open(page);
	const v = view(page);
	const skew = v.getByRole("note", { name: "Version skew" });
	await skew.getByRole("button", { name: /^Show machines/ }).click();
	await expect(v.locator(listed())).toHaveCount(2);
	upgraded = true;
	await v.getByTestId("diag-check-again").first().click();
	await expect(skew).toHaveCount(0);
	await expect(v.locator(listed())).toHaveCount(4);

	await page.route(/\/api\/v1\/diagnostics\/mbp-a/, () => {});
	await page.route(/\/api\/v1\/diagnostics$/, async (route) => {
		const res = await route.fetch();
		const all = await res.json();
		const [studio, mbp] = ["studio", "mbp-a"].map((id) =>
			all.machines.find((m: { machineId: string }) => m.machineId === id),
		);
		await route.fulfill({
			response: res,
			json: {
				...all,
				machines: [
					studio,
					...(checking
						? [{ ...mbp, pending: true, report: null, version: null }]
						: []),
				],
			},
		});
	});
	const problems = v.getByRole("radio", { name: /Problems only/ });
	await page.reload();
	await problems.click();
	await expect(v.getByText("No machine has a problem.")).toBeVisible();
	checking = true;
	await page.reload();
	await problems.click();
	await expect(
		v.getByText("No problems found yet. Still checking 1 machine."),
	).toBeVisible();
	await expect(v.getByText("No machine has a problem.")).toHaveCount(0);
});
