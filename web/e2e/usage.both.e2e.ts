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

	test("opens via sidebar/shortcuts, toggles metrics/ranges, filters, and passes contrast", async ({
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
		await expect(
			u.getByRole("list", { name: "By harness" }).locator("li"),
		).toHaveCount(3);
		await expect(
			u.getByRole("list", { name: "Machines not counted" }),
		).toContainText("mbp-b is asleep");
		expect(await contrastFailures(page, ".usage *")).toEqual([]);

		await page.keyboard.press("t");
		await expect(u.getByTestId("usage-total")).toHaveText(/^[\d.]+[KMBT]$/);
		await page.keyboard.press("ControlOrMeta+Shift+1");
		await expect(u.getByRole("img", { name: "Hourly tokens" })).toBeVisible();
		await page.keyboard.press("c");
		await expect(u.getByRole("img", { name: "Hourly cost" })).toBeVisible();
		await page.keyboard.press("Escape");
		await expect(page).not.toHaveURL(/#\/usage/);

		await page.goto("/#/usage");
		await u.getByRole("combobox", { name: "Harness" }).selectOption("codex");
		await expect(u.locator(".usage-sub")).toContainText("5 sessions");
		await u.getByRole("combobox", { name: "Harness" }).selectOption("");
		await u.getByRole("radio", { name: "Day" }).click();
		await expect(u.locator(".usage-breakdown .usage-row")).toHaveCount(7);
		await u.locator(".usage-chart-plot").first().hover();
		await expect(u.locator(".usage-tip")).toBeVisible();
	});

	test("model pricing sheet re-prices, local model is $0, and machine menu shows prices", async ({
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

		const localRow = u.locator(".usage-breakdown .usage-row", {
			hasText: "qwen3.8:27b",
		});
		await expect(localRow).toContainText("Local · $0");
		await localRow.click();
		await expect(
			page
				.getByRole("dialog", { name: "qwen3.8:27b" })
				.getByRole("button", { name: "Set price" }),
		).toHaveCount(0);
		await page.keyboard.press("Escape");

		await u
			.getByRole("combobox", { name: "Machine" })
			.selectOption({ label: "Model prices…" });
		const prices = page.getByRole("dialog", { name: "Model prices" });
		await expect(prices).toContainText("claude-opus-5-5");
		await prices.getByRole("button", { name: "Close" }).last().click();
	});

	test("empty and load-failure states", async ({ page, request, errors }) => {
		test.skip(isPhone(), "desktop only");
		await mockPost(request, "usage", { empty: true });
		await page.goto("/#/usage");
		await expect(usage(page).getByRole("status")).toHaveText("No usage yet.");
		await mockPost(request, "usage", { reset: true });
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

	test("session header shows context meter and $0 local inference", async ({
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
		await page.reload();
		await expect(head.locator(".usage-agent")).toContainText(
			"$0 · Local inference",
		);
	});
});

test.describe("usage tab (phone)", () => {
	test("More -> Session usage shows model table cleanly at 375px", async ({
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
		await topPage(page)
			.getByRole("button", { name: "More", exact: true })
			.click();
		await page
			.getByRole("menuitem", { name: "Session usage", exact: true })
			.click();
		const sheet = page.getByTestId("session-usage-sheet");
		await expect(sheet).toContainText("$3,070.94");
		await expect(
			sheet.getByRole("cell", { name: "1,234,567,890" }),
		).toBeVisible();
		await sheet.getByRole("button", { name: "Close" }).click();
		await expect(sheet).toHaveCount(0);
	});

	test("period, metric, pickers, model sheet, and dark contrast", async ({
		page,
	}) => {
		test.skip(!isPhone(), "phone only");
		await page.emulateMedia({ colorScheme: "dark" });
		await openPhoneUsage(page);
		const p = topPage(page);
		await expect(p.getByLabel("By harness").locator("li")).toHaveCount(3);
		await p
			.getByRole("radiogroup", { name: "Period" })
			.getByRole("radio", { name: "24h" })
			.click();
		await expect(p.getByRole("img", { name: "Hourly cost" })).toBeVisible();
		await p.getByRole("radio", { name: "Tokens" }).click();
		await expect(p.getByTestId("usage-total")).toHaveText(/^[\d.]+[KMBT]$/);
		expect(await contrastFailures(page, ".p-usage *")).toEqual([]);
		await p.getByTestId("usage-harness").click();
		await page
			.getByTestId("actions")
			.getByRole("button", { name: "Codex" })
			.click();
		await expect(p.getByTestId("usage-harness")).toContainText("Codex");
		await p.getByRole("radio", { name: "Cost" }).click();
		await p
			.getByLabel("Breakdown", { exact: true })
			.locator('[data-model="claude-opus-5-5"]')
			.click();
		await expect(
			page.getByRole("dialog", { name: "claude-opus-5-5" }),
		).toBeVisible();
		await page
			.getByTestId("usage-sheet")
			.getByRole("button", { name: "Close" })
			.last()
			.click();
	});

	test("long names wrap cleanly at 320px without sideways scroll", async ({
		page,
	}) => {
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
			report.rows[0]!.model = model;
			await route.fulfill({ response, json: report });
		});
		await openPhoneUsage(page);
		const p = topPage(page);
		const label = p
			.getByTestId("limit-row")
			.filter({ hasText: "extended context" })
			.locator(".limits-name");
		const track = (await p
			.getByTestId("limit-row")
			.filter({ hasText: "extended context" })
			.locator(".limits-bar")
			.boundingBox())!;
		const lines = await label.evaluate((el) => {
			const range = document.createRange();
			range.selectNodeContents(el);
			return [...range.getClientRects()].map((r) => ({
				bottom: r.bottom,
				right: r.right,
			}));
		});
		expect(new Set(lines.map((r) => r.bottom)).size).toBeGreaterThan(1);
		expect(Math.max(...lines.map((r) => r.bottom))).toBeLessThanOrEqual(
			track.y,
		);
		expect(Math.max(...lines.map((r) => r.right))).toBeLessThanOrEqual(320);
		expect(
			await p.evaluate(
				(el) =>
					[...el.querySelectorAll(".p-usage *")].filter((e) => {
						const b = e.getBoundingClientRect();
						return b.width > 0 && (b.right > innerWidth + 0.5 || b.left < -0.5);
					}).length,
			),
		).toBe(0);
	});
});
