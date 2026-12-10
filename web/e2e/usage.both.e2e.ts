/**
 * The usage page and session usage controls on desktop and phone.
 * Mock data: web/mock/usage.ts (mbp-b is asleep).
 */
import type { Page } from "@playwright/test";
import type { UsageReport } from "../src/api/types.ts";
import { agentId, expect, ready, test } from "./fixtures.ts";
import { isPhone, mockPost, topPage } from "./helpers.ts";
import { contrastFailures } from "./ui-audit.ts";

const usage = (page: Page) => page.getByRole("main", { name: "Usage" });

async function openPhoneUsage(page: Page) {
	await page.goto("/");
	await page.getByTestId("tab-usage").click();
	await expect(page).toHaveURL(/#\/usage$/);
	await expect(topPage(page).getByTestId("usage-total")).toHaveText(
		/^\$[\d,.]+$/,
	);
}

test.describe("usage page (desktop)", () => {
	test.afterEach(async ({ request }) => {
		if (!isPhone()) await mockPost(request, "usage", { reset: true });
	});

	test("sidebar button opens it; totals, harness rows, chart and machine errors", async ({
		page,
	}) => {
		test.skip(isPhone(), "desktop only");
		await ready(page);
		await page
			.locator(".d-brand")
			.getByRole("button", { name: "Usage" })
			.click();
		await expect(page).toHaveURL(/#\/usage$/);
		const u = usage(page);
		await expect(u.getByTestId("usage-total")).toHaveText(/^\$[\d,.]+$/);
		await expect(u.locator(".usage-sub")).toContainText(
			"35 sessions · API estimate",
		);
		const rows = u.getByRole("list", { name: "By harness" }).locator("li");
		await expect(rows).toHaveCount(3);
		await expect(rows.first()).toContainText("Claude Code");
		await expect(u.getByRole("img", { name: "Daily cost" })).toBeVisible();
		await expect(
			u.getByRole("list", { name: "Machines not counted" }),
		).toContainText("mbp-b is asleep");
		await expect(
			u.getByRole("list", { name: "Machines not counted" }),
		).not.toContainText("mbp-b: mbp-b");
		await u.getByRole("button", { name: "About unpriced usage" }).click();
		await expect(u.getByRole("note")).toContainText("acme-coder-9");
		await expect(u.getByRole("note")).not.toContainText("qwen3.8");
		await expect(u.locator("dl.usage-totals")).toContainText("Cache savings");
		expect(await contrastFailures(page, ".usage *")).toEqual([]);
	});

	test("keys: T and C, mod+shift+1..4, Esc goes back", async ({ page }) => {
		test.skip(isPhone(), "desktop only");
		await ready(page);
		await page.keyboard.press("ControlOrMeta+u");
		const u = usage(page);
		await expect(u.getByTestId("usage-total")).toBeVisible();
		await page.keyboard.press("t");
		await expect(u.getByRole("radio", { name: "Tokens" })).toHaveAttribute(
			"aria-checked",
			"true",
		);
		await expect(u.getByTestId("usage-total")).toHaveText(/^[\d.]+[KMBT]$/);
		await page.keyboard.press("ControlOrMeta+Shift+1");
		await expect(u.getByRole("radio", { name: "24h" })).toHaveAttribute(
			"aria-checked",
			"true",
		);
		await expect(u.getByRole("img", { name: "Hourly tokens" })).toBeVisible();
		await page.keyboard.press("c");
		await expect(u.getByRole("img", { name: "Hourly cost" })).toBeVisible();
		await page.keyboard.press("ControlOrMeta+Shift+3");
		await expect(u.getByRole("radio", { name: "30d" })).toHaveAttribute(
			"aria-checked",
			"true",
		);
		await page.keyboard.press("Escape");
		await expect(page).not.toHaveURL(/#\/usage/);
	});

	test("Cmd-K opens it", async ({ page }) => {
		test.skip(isPhone(), "desktop only");
		await ready(page);
		await page
			.getByRole("navigation", { name: "Main" })
			.getByRole("button", { name: "Search", exact: true })
			.click();
		await page.getByRole("combobox", { name: "Search" }).fill("tokens");
		await page
			.getByRole("listbox", { name: "Results" })
			.getByRole("option", { name: /Usage/ })
			.click();
		await expect(page).toHaveURL(/#\/usage$/);
	});

	test("filters, breakdown by day, the chart tooltip", async ({ page }) => {
		test.skip(isPhone(), "desktop only");
		await page.goto("/#/usage");
		const u = usage(page);
		await u.getByRole("combobox", { name: "Harness" }).selectOption("codex");
		await expect(
			u.getByRole("list", { name: "By harness" }).locator("li"),
		).toHaveCount(1);
		await expect(u.locator(".usage-sub")).toContainText("5 sessions");
		await u.getByRole("combobox", { name: "Harness" }).selectOption("");
		await u.getByRole("combobox", { name: "Machine" }).selectOption("desk");
		await expect(u.getByRole("list", { name: "By harness" })).toContainText(
			"pi",
		);
		await u.getByRole("radio", { name: "Day" }).click();
		await expect(u.locator(".usage-breakdown .usage-row")).toHaveCount(7);
		const plot = u.locator(".usage-chart-plot").first();
		await plot.hover();
		await expect(u.locator(".usage-tip")).toBeVisible();
	});

	test("model sheet: trend, Set price re-prices, Esc closes the sheet only", async ({
		page,
	}) => {
		test.skip(isPhone(), "desktop only");
		await page.goto("/#/usage");
		const u = usage(page);
		const row = u.locator(".usage-breakdown .usage-row", {
			hasText: "acme-coder-9",
		});
		await expect(row).toContainText("No price");
		await row.click();
		const sheet = page.getByRole("dialog", { name: "acme-coder-9" });
		await expect(sheet).toContainText("Cache hit rate");
		await expect(
			sheet.getByRole("button", { name: "Set price" }),
		).toBeDisabled();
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
		await expect(
			sheet.getByRole("button", { name: "Use default" }),
		).toBeVisible();
		await page.keyboard.press("Escape");
		await expect(sheet).toHaveCount(0);
		await expect(page).toHaveURL(/#\/usage$/);
		await expect(row).toContainText(/^acme-coder-9\$[\d,.]+$/);
		await row.click();
		await sheet.getByRole("button", { name: "Use default" }).click();
		await expect(sheet.getByLabel("Input", { exact: true })).toHaveValue("");
		await expect(
			sheet.getByRole("button", { name: "Set price" }),
		).toBeDisabled();
	});

	test("a local model reads Local · $0 and has no price form", async ({
		page,
	}) => {
		test.skip(isPhone(), "desktop only");
		await page.goto("/#/usage");
		const u = usage(page);
		const row = u.locator(".usage-breakdown .usage-row", {
			hasText: "qwen3.8:27b",
		});
		await expect(row).toContainText("Local · $0");
		await expect(row).not.toContainText("[local]");
		await row.click();
		const sheet = page.getByRole("dialog", { name: "qwen3.8:27b" });
		await expect(sheet).toContainText("Local · $0");
		await expect(sheet.getByRole("button", { name: "Set price" })).toHaveCount(
			0,
		);
	});

	test("model prices from the machine menu", async ({ page }) => {
		test.skip(isPhone(), "desktop only");
		await page.goto("/#/usage");
		const u = usage(page);
		await u
			.getByRole("combobox", { name: "Machine" })
			.selectOption({ label: "Model prices…" });
		const sheet = page.getByRole("dialog", { name: "Model prices" });
		await expect(sheet).toContainText("claude-opus-5-5");
		await expect(sheet).toContainText("No price yet: acme-coder-9");
		await sheet.getByRole("button", { name: "Close" }).last().click();
		await expect(sheet).toHaveCount(0);
	});

	test("empty: No usage yet.", async ({ page, request }) => {
		test.skip(isPhone(), "desktop only");
		await mockPost(request, "usage", { empty: true });
		await page.goto("/#/usage");
		await expect(usage(page).getByRole("status")).toHaveText("No usage yet.");
	});

	test("a load failure offers Try again", async ({ page, errors }) => {
		test.skip(isPhone(), "desktop only");
		await page.route(/\/api\/v1\/usage(\?|$)/, (r) =>
			r.fulfill({ status: 503, body: "{}" }),
		);
		await page.goto("/#/usage");
		await expect(usage(page).getByRole("alert")).toContainText(
			"Couldn't load usage.",
		);
		errors.splice(
			0,
			errors.length,
			...errors.filter((e) => !/status of 503/.test(e)),
		);
	});

	test("the session header shows a $0 local inference cost", async ({
		page,
		request,
	}) => {
		test.skip(isPhone(), "desktop only");
		const id = await agentId(request, "name=codex@apparish");
		await page.route(/\/api\/v1\/agents\/[^/]+\/usage$/, async (route) => {
			const response = await route.fetch();
			await route.fulfill({
				response,
				json: {
					...(await response.json()),
					cost: 0,
					costSources: ["local"],
					tokenSources: ["local"],
				},
			});
		});
		await page.goto(`/#/a/${encodeURIComponent(id)}`);
		await expect(page.locator(".d-session-head .usage-agent")).toContainText(
			"$0 · Local inference",
		);
	});

	test("session estimate separates models across a resumed conversation", async ({
		page,
		request,
	}) => {
		test.skip(isPhone(), "desktop only");
		const id = await agentId(request, "name=codex@apparish");
		await page.route(/\/api\/v1\/agents\/[^/]+\/usage$/, async (route) => {
			const original = await route.fetch();
			await route.fulfill({
				response: original,
				json: {
					...(await original.json()),
					cost: 12,
					costSources: ["estimated"],
					period: {
						firstHour: Date.UTC(2026, 10, 9, 18),
						lastHour: Date.UTC(2026, 10, 23, 18),
					},
					byModel: [
						{
							model: "claude-fable-5-2",
							cost: 8,
							records: 1,
							totalTokens: 1_000_000,
						},
						{
							model: "claude-opus-5-5",
							cost: 4,
							records: 1,
							totalTokens: 1_000_000,
						},
					],
				},
			});
		});
		await page.goto(`/#/a/${encodeURIComponent(id)}`);
		const estimate = page.getByRole("button", { name: /\$12.00.*estimate/i });
		await expect(estimate).toContainText(/Nov.*9.*23/);
		await estimate.click();
		const detail = page.getByRole("dialog", { name: "Session usage by model" });
		await expect(
			detail.getByRole("row", { name: /claude-fable-5-2/ }),
		).toContainText("$8.00");
		await expect(
			detail.getByRole("row", { name: /claude-opus-5-5/ }),
		).toContainText("$4.00");
		await expect(detail.getByRole("cell", { name: "1,000,000" })).toHaveCount(
			2,
		);
		await expect(detail).toContainText("subagent");
		await page.keyboard.press("Escape");
		await expect(detail).toHaveCount(0);
	});

	test("session cost shows a known subtotal beside an unpriced model", async ({
		page,
		request,
	}) => {
		test.skip(isPhone(), "desktop only");
		const id = await agentId(request, "name=codex@apparish");
		await page.route(/\/api\/v1\/agents\/[^/]+\/usage$/, async (route) => {
			const response = await route.fetch();
			await route.fulfill({
				response,
				json: {
					...(await response.json()),
					cost: null,
					pricedSubtotal: 39.74,
					costSources: ["estimated", "unavailable"],
					byModel: [
						{ model: "gemini-4-neon", cost: 39.74, records: 234 },
						{ model: "unpriced-preview", cost: null, records: 2 },
					],
				},
			});
		});
		await page.goto(`/#/a/${encodeURIComponent(id)}`);
		await page
			.getByRole("button", { name: "$39.74 · Partial API estimate" })
			.click();
		await expect(
			page.getByRole("row", { name: /unpriced-preview/ }),
		).toContainText("Unpriced");
		await expect(
			page.getByRole("dialog", { name: "Session usage by model" }),
		).toContainText("subtotal includes only models with a price");
	});

	test("the session header shows context and cost", async ({
		page,
		request,
	}) => {
		test.skip(isPhone(), "desktop only");
		const id = await agentId(request, "name=codex@apparish");
		await page.goto(`/#/a/${encodeURIComponent(id)}`);
		const head = page.locator(".d-session-head");
		await expect(head.locator(".usage-agent")).toContainText(
			/Context: \d+% used/,
		);
		await expect(
			head.getByRole("meter", { name: "Context used" }),
		).toBeVisible();
	});
});

test.describe("usage tab (phone)", () => {
	test("More shows the current session's model usage at 375px", async ({
		page,
		request,
	}) => {
		test.skip(!isPhone(), "phone only");
		await page.setViewportSize({ width: 375, height: 812 });
		const id = await agentId(request, "name=codex@apparish");
		await page.route(/\/api\/v1\/agents\/[^/]+\/usage$/, async (route) => {
			const source = await route.fetch();
			await route.fulfill({
				response: source,
				json: {
					...(await source.json()),
					cost: 3070.94,
					costSources: ["estimated"],
					period: {
						firstHour: Date.UTC(2026, 10, 9, 18),
						lastHour: Date.UTC(2026, 10, 30, 18),
					},
					byModel: [
						{
							model: "claude-opus-5-5",
							cost: 2637.73,
							records: 18973,
							totalTokens: 1234567890,
						},
						{
							model: "claude-haiku-5-5",
							cost: 0.09,
							records: 10,
							totalTokens: 455850,
						},
					],
				},
			});
		});
		await page.goto(`/#/a/${encodeURIComponent(id)}`);
		const more = topPage(page).getByRole("button", {
			name: "More",
			exact: true,
		});
		await more.click();
		await page
			.getByRole("menuitem", { name: "Session usage", exact: true })
			.click();
		await expect(
			page.getByRole("dialog", { name: "Session usage by model" }),
		).toBeVisible();
		const sheet = page.getByTestId("session-usage-sheet");
		await expect(sheet).toBeVisible();
		await expect(sheet).toContainText("$3,070.94");
		await expect(sheet.getByRole("row", { name: /claude-opus/ })).toContainText(
			"$2,637.73",
		);
		await expect(
			sheet.getByRole("cell", { name: "1,234,567,890" }),
		).toBeVisible();
		await expect(
			sheet.getByRole("row", { name: /claude-haiku/ }),
		).toContainText("$0.09");
		await expect(sheet).toContainText(/Nov.*9.*30/);
		const layout = await sheet.locator("table").evaluate((el) => ({
			right: el.getBoundingClientRect().right,
			left: el.getBoundingClientRect().left,
			body: document.documentElement.scrollWidth,
		}));
		expect(layout.left).toBeGreaterThanOrEqual(0);
		expect(layout.right).toBeLessThanOrEqual(375);
		expect(layout.body).toBe(375);
		await sheet.getByRole("button", { name: "Close" }).click();
		await expect(sheet).toHaveCount(0);
		await more.click();
		await page
			.getByRole("menuitem", { name: "Session usage", exact: true })
			.click();
		await expect(sheet).toBeVisible();
		await page.keyboard.press("Escape");
		await expect(sheet).toHaveCount(0);
	});

	test("period, metric, pickers, model sheet", async ({ page }) => {
		test.skip(!isPhone(), "phone only");
		await openPhoneUsage(page);
		const p = topPage(page);
		await expect(p.getByLabel("By harness").locator("li")).toHaveCount(3);
		await expect(p.getByRole("button", { name: /refresh/i })).toHaveCount(0);

		await p
			.getByRole("radiogroup", { name: "Period" })
			.getByRole("radio", { name: "24h" })
			.click();
		await expect(p.getByRole("radio", { name: "24h" })).toHaveAttribute(
			"aria-checked",
			"true",
		);
		await expect(p.getByRole("img", { name: "Hourly cost" })).toBeVisible();
		await p.getByRole("radio", { name: "Tokens" }).click();
		await expect(p.getByTestId("usage-total")).toHaveText(/^[\d.]+[KMBT]$/);
		expect(await contrastFailures(page, ".p-usage *")).toEqual([]);

		await p.getByTestId("usage-harness").click();
		const sheet = page.getByTestId("actions");
		await sheet.getByRole("button", { name: "Codex" }).click();
		await expect(p.getByTestId("usage-harness")).toContainText("Codex");
		await expect(p.getByLabel("By harness").locator("li")).toHaveCount(1);
		await p.getByTestId("usage-harness").click();
		await sheet.getByRole("button", { name: "All harnesses" }).click();
		await expect(p.getByTestId("usage-harness")).toContainText("All");

		await p.getByRole("radio", { name: "Cost" }).click();
		await expect(
			p
				.getByLabel("Breakdown", { exact: true })
				.locator('[data-model="qwen3.8:27b[local]"]'),
		).toContainText("Local · $0");
		await p
			.getByLabel("Breakdown", { exact: true })
			.locator('[data-model="claude-opus-5-5"]')
			.click();
		await expect(
			page.getByRole("dialog", { name: "claude-opus-5-5" }),
		).toBeVisible();
		const model = page.getByTestId("usage-sheet");
		await expect(model).toContainText("Per million tokens");
		await model.getByRole("button", { name: "Close" }).last().click();
		await expect(model).toHaveCount(0);

		await page.getByTestId("tab-agents").click();
		await expect(page).not.toHaveURL(/#\/usage/);
	});

	test("AA contrast in dark", async ({ page }) => {
		test.skip(!isPhone(), "phone only");
		await page.emulateMedia({ colorScheme: "dark" });
		await openPhoneUsage(page);
		expect(await contrastFailures(page, ".p-usage *")).toEqual([]);
	});

	test("long names wrap above the bars on a narrow phone", async ({ page }) => {
		test.skip(!isPhone(), "phone only");
		await page.setViewportSize({ width: 320, height: 700 });
		const model =
			"research/long-context-model-with-a-very-long-version-identifier";
		await page.route("**/api/v1/usage?*", async (route) => {
			const response = await route.fetch();
			const report: UsageReport = await response.json();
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
			report.limits.push({
				...report.limits[0]!,
				window: "daily",
				label: "Daily",
				reached: true,
				usedPercent: 100,
			});
			report.rows[0]!.model = model;
			await route.fulfill({ response, json: report });
		});
		await openPhoneUsage(page);
		const p = topPage(page);
		for (const [row, name, bar] of [
			[
				p.getByTestId("limit-row").filter({ hasText: "extended context" }),
				".limits-name",
				".limits-bar",
			],
			[p.locator(`[data-model="${model}"]`), ".p-usage-model", ".usage-bar"],
		] as const) {
			const label = row.locator(name);
			await expect(label).toBeVisible();
			const lines = await label.evaluate((el) => {
				const range = document.createRange();
				range.selectNodeContents(el);
				return [...range.getClientRects()].map((r) => ({
					bottom: r.bottom,
					right: r.right,
				}));
			});
			expect(new Set(lines.map((r) => r.bottom)).size).toBeGreaterThan(1);
			const track = (await row.locator(bar).boundingBox())!;
			expect(Math.max(...lines.map((r) => r.bottom))).toBeLessThanOrEqual(
				track.y,
			);
			expect(Math.max(...lines.map((r) => r.right))).toBeLessThanOrEqual(320);
		}
		const meters = await p.getByRole("meter").evaluateAll((bars) =>
			bars.map((bar) => ({
				track: bar.getBoundingClientRect().width,
				fill: bar.firstElementChild!.getBoundingClientRect().width,
				percent: Number(bar.getAttribute("aria-valuenow")),
			})),
		);
		expect(meters).toHaveLength(2);
		expect(meters[0]!.track).toBe(meters[1]!.track);
		for (const { track, fill, percent } of meters) {
			expect(Math.abs(fill - (track * percent) / 100)).toBeLessThan(1);
		}
		await p.getByRole("button", { name: new RegExp(model) }).click();
		const heading = page
			.getByTestId("usage-sheet")
			.getByRole("heading", { name: model });
		await expect(heading).toBeVisible();
		expect(
			await heading.evaluate((el) => el.scrollWidth <= el.clientWidth),
		).toBe(true);
	});

	for (const width of [320, 375, 430])
		test(`fits ${width} px: no sideways scroll, the chart fills its card`, async ({
			page,
		}) => {
			test.skip(!isPhone(), "phone only");
			await page.setViewportSize({ width, height: 800 });
			await openPhoneUsage(page);
			const p = topPage(page);
			const r = await p.evaluate((el) => {
				const card = el
					.querySelector(".p-usage-chart")!
					.getBoundingClientRect();
				const chart = el
					.querySelector(".p-usage-chart .usage-chart")!
					.getBoundingClientRect();
				const overflow = [...el.querySelectorAll(".p-usage *")]
					.filter((e) => {
						const b = e.getBoundingClientRect();
						return b.width > 0 && (b.right > innerWidth + 0.5 || b.left < -0.5);
					})
					.map((e) => e.className || e.tagName)
					.slice(0, 5);
				const labels = [
					...el.querySelectorAll(".usage-chart-x span, .usage-chart-y span"),
				].map((s) => Number.parseFloat(getComputedStyle(s).fontSize));
				const segs = [...el.querySelectorAll('[role="radio"]')].map(
					(b) => b.getBoundingClientRect().height,
				);
				const tracks = [
					...el.querySelectorAll(".limits-bar, .usage-breakdown .usage-bar"),
				].map((bar) => bar.getBoundingClientRect());
				return {
					trackLefts: tracks.map((bar) => bar.left),
					trackRights: tracks.map((bar) => bar.right),
					card: card.width,
					chart: chart.width,
					overflow,
					minLabel: Math.min(...labels),
					minSeg: Math.min(...segs),
					scroll: document.scrollingElement!.scrollWidth - innerWidth,
				};
			});
			expect(r.overflow).toEqual([]);
			expect(r.scroll).toBeLessThanOrEqual(0);
			expect(r.chart).toBeGreaterThan(r.card * 0.85);
			expect(r.minLabel).toBeGreaterThanOrEqual(11);
			expect(r.minSeg).toBeGreaterThanOrEqual(44);
			expect(r.trackLefts.length).toBeGreaterThan(1);
			for (const edges of [r.trackLefts, r.trackRights]) {
				expect(Math.max(...edges) - Math.min(...edges)).toBeLessThanOrEqual(1);
			}
			await p.getByRole("radio", { name: /By day|By hour/ }).click();
			const timeTracks = await p
				.locator(".limits-bar, .usage-breakdown .usage-bar")
				.evaluateAll((bars) =>
					bars.map((bar) => {
						const { left, right } = bar.getBoundingClientRect();
						return { left, right };
					}),
				);
			expect(timeTracks.length).toBeGreaterThan(1);
			for (const track of timeTracks) {
				expect(Math.abs(track.left - r.trackLefts[0]!)).toBeLessThanOrEqual(1);
				expect(Math.abs(track.right - r.trackRights[0]!)).toBeLessThanOrEqual(
					1,
				);
			}
		});
});
