import type { UsageReport } from "../src/api/types.ts";
import { agentId, expect, openHeaderDetails, ready, test } from "./fixtures.ts";
import { isPhone, mockPost, topPage } from "./helpers.ts";
import { contrastFailures } from "./ui-audit.ts";

test.afterEach(({ request }) => mockPost(request, "usage", { reset: true }));

test("usage metrics, pricing edit, empty/error states, session meter, and 320px dark wrap", async ({
	page,
	request,
	errors,
}) => {
	if (isPhone()) {
		await page.setViewportSize({ width: 375, height: 812 });
		const id = await agentId(request, "name=codex@apparish");
		await page.route(/\/api\/v1\/agents\/[^/]+\/usage$/, async (r) => {
			const src = await r.fetch();
			await r.fulfill({
				response: src,
				json: {
					...(await src.json()),
					cost: 3070.94,
					byModel: [
						{
							model: "claude-opus-5-5",
							cost: 2637.73,
							records: 18973,
							totalTokens: 1234567890,
						},
					],
				},
			});
		});
		await page.goto(`/#/a/${encodeURIComponent(id)}`);
		await topPage(page)
			.getByRole("button", { name: "More", exact: true })
			.click();
		await page.getByRole("menuitem", { name: "Session…" }).click();
		await page
			.getByRole("menuitem", { name: "Session usage", exact: true })
			.click();
		const sheet = page.getByTestId("session-usage-sheet");
		await expect(sheet).toContainText("$3,070.94");
		await expect(sheet.getByLabel("Session tokens")).toContainText(
			"Cache reads",
		);
		await expect(sheet).toContainText("1,234,567,890 tokens");
		await sheet.getByRole("button", { name: "Close" }).click();

		await page.setViewportSize({ width: 320, height: 700 });
		await page.emulateMedia({ colorScheme: "dark" });
		await page.route("**/api/v1/usage?*", async (r) => {
			const res = await r.fetch();
			const report: UsageReport = await res.json();
			report.limits = [
				{
					machine: "studio",
					harness: "codex",
					account: "codex",
					window: "weekly",
					label: "Weekly usage for the extended context window",
					usedPercent: 62,
					reached: false,
					resetsAt: null,
					at: Date.now(),
					plan: "pro",
				},
			];
			report.rows[0]!.model =
				"research/long-context-model-with-a-very-long-version-identifier";
			await r.fulfill({ response: res, json: report });
		});
		await page.goto("/#/usage");
		const p = topPage(page);
		await expect(p.getByTestId("usage-total")).toHaveText(/^\$[\d,.]+$/);
		await expect(p.getByText("Cache hit rate", { exact: true })).toBeVisible();
		expect(await contrastFailures(page, ".p-usage *")).toEqual([]);
		await mockPost(request, "realtime", {
			action: "limit",
			warning: {
				harness: "codex",
				label: "Weekly",
				level: 95,
				reached: false,
				usedPercent: 96,
			},
		});
		const toast = page.locator("[data-sonner-toast]").filter({
			hasText: "Codex is at 96% of its weekly limit",
		});
		await expect(toast).toBeVisible();
		await p.getByTestId("usage-harness").click();
		await expect(toast).toBeHidden();
		await page
			.getByTestId("actions")
			.getByRole("button", { name: "Codex" })
			.click();
		await expect(p.getByTestId("usage-harness")).toContainText("Codex");
		expect(
			await p.evaluate(
				(el) =>
					[...el.querySelectorAll(".p-usage *")].filter((e) => {
						const b = e.getBoundingClientRect();
						return b.width > 0 && (b.right > innerWidth + 0.5 || b.left < -0.5);
					}).length,
			),
		).toBe(0);
		return;
	}

	await ready(page);
	await page.locator(".d-brand").getByRole("button", { name: "Usage" }).click();
	await expect(page).toHaveURL(/#\/usage$/);
	const u = page.getByRole("main", { name: "Usage" });
	await expect(u.getByTestId("usage-total")).toHaveText(/^\$[\d,.]+$/);
	await expect(
		u.getByRole("list", { name: "Machines not counted" }),
	).toContainText("mbp-b is asleep");
	// PF-01: each y-axis label sits on the grid line of its own value.
	const gaps = await u
		.locator(".usage-chart")
		.first()
		.evaluate((chart) => {
			const mid = (el: Element) => {
				const b = el.getBoundingClientRect();
				return (b.top + b.bottom) / 2;
			};
			const lines = [...chart.querySelectorAll(".usage-grid")].map(mid);
			return [...chart.querySelectorAll(".usage-tick")].map((tick, i) =>
				Math.abs(mid(tick) - lines[i]!),
			);
		});
	expect(gaps.length).toBeGreaterThan(1);
	for (const gap of gaps) expect(gap).toBeLessThanOrEqual(2);
	await expect(u.locator(".usage-tick").first()).toHaveText("$0");
	await expect(u.locator(".usage-sub")).not.toContainText("unavailable");
	await expect(
		u.getByRole("button", { name: "Model prices", exact: true }),
	).toBeVisible();
	await expect(u.locator("option", { hasText: "Model prices" })).toHaveCount(0);
	await expect(u.getByText("Cache hit rate", { exact: true })).toBeVisible();
	expect(await contrastFailures(page, ".usage *")).toEqual([]);
	await page.keyboard.press("t");
	await expect(u.getByTestId("usage-total")).toHaveText(/^[\d.]+[KMBT]$/);
	await page.keyboard.press("c");
	await u.getByRole("combobox", { name: "Harness" }).selectOption("codex");
	await expect(u.locator(".usage-sub")).toContainText("5 sessions");
	await expect(
		u.getByTestId("limit-row").filter({ hasNotText: "Codex" }),
	).toHaveCount(0);
	await u.getByRole("combobox", { name: "Harness" }).selectOption("");

	const row = u.locator(".usage-breakdown .usage-row", {
		hasText: "acme-coder-9",
	});
	await row.click();
	const sheet = page.getByRole("dialog", { name: "acme-coder-9" });
	for (const [label, v] of [
		["Input", "1"],
		["Output", "8"],
		["Cache read", "0.1"],
		["Cache write (5m)", "0"],
		["Cache write (1h)", "0"],
	] as const)
		await sheet.getByLabel(label, { exact: true }).fill(v);
	await sheet.getByRole("button", { name: "Set price" }).click();
	await expect(sheet.getByRole("status")).toContainText("Saved.");
	await page.keyboard.press("Escape");
	await expect(row).toContainText(/^acme-coder-9\$[\d,.]+$/);
	await expect(
		u.locator(".usage-breakdown .usage-row", { hasText: "qwen3.8:27b" }),
	).toContainText("Local · $0");

	await mockPost(request, "usage", { empty: true });
	await page.reload();
	await expect(u.locator('[data-state="empty"]')).toContainText(
		"No usage yet.",
	);
	await mockPost(request, "usage", { reset: true });
	await page.route(/\/api\/v1\/usage(\?|$)/, (r) =>
		r.fulfill({ status: 503, body: "{}" }),
	);
	await page.reload();
	await expect(u.getByRole("alert")).toContainText("Couldn't load usage.");
	errors.splice(
		0,
		errors.length,
		...errors.filter((e) => !/status of 503/.test(e)),
	);
	await page.unroute(/\/api\/v1\/usage(\?|$)/);
	await page.goto(
		`/#/a/${encodeURIComponent(await agentId(request, "name=codex@apparish"))}`,
	);
	await expect(page.locator(".d-session-head .usage-agent")).toContainText(
		/Context: \d+% used/,
	);
	await openHeaderDetails(page);
	await page.locator(".d-session-head .usage-agent button").click();
	await expect(page.getByLabel("Session tokens")).toContainText("Cache writes");
});

test("a harness with no usage in the new period stays visible in the filter", async ({
	page,
}) => {
	test.skip(isPhone(), "the phone row shows the filter itself");
	let empty = false;
	await page.route("**/api/v1/usage?*", async (r) => {
		const res = await r.fetch();
		const report: UsageReport = await res.json();
		if (empty) {
			report.rows = report.rows.filter((row) => row.harness !== "codex");
			report.limits = report.limits?.filter((l) => l.harness !== "codex");
		}
		await r.fulfill({ response: res, json: report });
	});
	await ready(page);
	await page.evaluate(() => (location.hash = "#/usage"));
	const u = page.getByRole("main", { name: "Usage" });
	const harness = u.getByRole("combobox", { name: "Harness" });
	await harness.selectOption("codex");
	empty = true;
	await u
		.locator(".usage-seg-period")
		.getByRole("radio", { name: "90d" })
		.click();
	await expect(u.locator('[data-state="empty"]')).toBeVisible();
	await expect(harness).toHaveValue("codex");
	await harness.selectOption("");
	await expect(u.locator(".usage-breakdown .usage-row").first()).toBeVisible();
});

test("a price typed for one model does not move to another model", async ({
	page,
}) => {
	test.skip(isPhone(), "one form on both shells");
	await page.route("**/api/v1/usage?*", async (r) => {
		const res = await r.fetch();
		const report: UsageReport = await res.json();
		const row = report.rows[0]!;
		report.rows.push(
			{ ...row, model: "alpha-1", cost: null },
			{ ...row, model: "beta-1", cost: null },
		);
		await r.fulfill({ response: res, json: report });
	});
	await ready(page);
	await page.evaluate(() => (location.hash = "#/usage"));
	await page.getByRole("button", { name: "Model prices", exact: true }).click();
	const sheet = page.getByRole("dialog", { name: "Model prices" });
	await sheet.getByRole("button", { name: "alpha-1" }).click();
	const input = sheet.getByLabel("Input", { exact: true });
	await input.fill("7");
	await sheet.getByRole("button", { name: "beta-1" }).click();
	await expect(sheet.getByRole("form", { name: /beta-1/ })).toBeVisible();
	await expect(input).toHaveValue("");
});

test("the inspector shows the context the harness reports", async ({
	page,
	request,
}) => {
	test.skip(isPhone(), "one inspector on both shells");
	const id = await agentId(request, "name=codex@apparish");
	await page.route(/\/api\/v1\/agents\/[^/]+\/usage$/, async (r) => {
		const res = await r.fetch();
		await r.fulfill({
			response: res,
			json: {
				...(await res.json()),
				context: { used: 50_000, window: 400_000 },
			},
		});
	});
	await page.goto(`/#/a/${encodeURIComponent(id)}`);
	await page.getByRole("button", { name: "Inspector", exact: true }).click();
	await expect(
		page.getByRole("region", { name: "Context meter" }),
	).toContainText(/Context\s*50\.0k \/ 400\.0k \(13%\)/);
});
