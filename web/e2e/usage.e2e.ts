import type { UsageReport } from "../src/api/types.ts";
import {
	agentId,
	allowError,
	expect,
	openHeaderDetails,
	ready,
	test,
} from "./fixtures.ts";
import { mockPost } from "./helpers.ts";

test.afterEach(async ({ request }) => {
	await mockPost(request, "usage", { reset: true });
});

test("usage metrics, pricing edit, empty/error states, and session meter", async ({
	browser,
	screen,
	request,
	errors,
}) => {
	await ready(browser);
	await browser
		.locator(".d-brand")
		.getByRole("button", { name: "Usage" })
		.click();
	await expect(browser).toHaveURL(/#\/usage$/);
	const u = screen.getByRole("main", { name: "Usage" });
	await expect(u.getByTestId("usage-total")).toHaveText(/^\$[\d,.]+$/);
	await expect(
		u.getByRole("list", { name: "Machines not counted" }),
	).toContainText("mbp-b is asleep");
	const gaps = await browser.evaluate<number[]>(() => {
		const chart = document.querySelector(".usage-chart")!;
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
	await expect(browser.locator(".usage-tick").first()).toHaveText("$0");
	await expect(browser.locator(".usage-sub")).not.toContainText("unavailable");
	await expect(u.getByRole("button", { name: "Model prices" })).toBeVisible();
	await expect(
		browser
			.locator('main[aria-label="Usage"] option')
			.filter({ hasText: "Model prices" }),
	).toHaveCount(0);
	await expect(u.getByText("Cache hit rate")).toBeVisible();
	await browser.keyboard.press("t");
	await expect(u.getByTestId("usage-total")).toHaveText(/^[\d.]+[KMBT]$/);
	await browser.keyboard.press("c");
	await u
		.getByRole("combobox", { name: "Harness" })
		.selectOption({ value: "codex" });
	await expect(browser.locator(".usage-sub")).toContainText("5 sessions");
	await expect(
		u.getByTestId("limit-row").filter({ hasNotText: "Codex" }),
	).toHaveCount(0);
	await u
		.getByRole("combobox", { name: "Harness" })
		.selectOption({ value: "" });

	const row = browser
		.locator(".usage-breakdown .usage-row")
		.filter({ hasText: "acme-coder-9" });
	await row.click();
	const sheet = screen.getByRole("dialog", { name: "acme-coder-9" });
	for (const [label, v] of [
		["Input", "1"],
		["Output", "8"],
		["Cache read", "0.1"],
		["Cache write (5m)", "0"],
		["Cache write (1h)", "0"],
	] as const)
		await sheet.getByLabel(label).fill(v);
	await sheet.getByRole("button", { name: "Set price" }).click();
	await expect(sheet.getByRole("status")).toContainText("Saved.");
	await browser.keyboard.press("Escape");
	await expect(row).toContainText(/^acme-coder-9\s*\$[\d,.]+$/);
	await expect(
		browser
			.locator(".usage-breakdown .usage-row")
			.filter({ hasText: "qwen3.8:27b" }),
	).toContainText("Local · $0");

	await mockPost(request, "usage", { empty: true });
	await browser.reload();
	await expect(browser.locator('[data-state="empty"]')).toContainText(
		"No usage yet.",
	);
	await mockPost(request, "usage", { reset: true });
	await browser.route(/\/api\/v1\/usage(\?|$)/, (r) =>
		r.fulfill({ status: 503, body: "{}" }),
	);
	await browser.reload();
	await expect(u.getByRole("alert")).toContainText("Couldn't load usage.");
	allowError(errors, /status of 503|\b503\b/);
	await browser.unroute(/\/api\/v1\/usage(\?|$)/);
	await browser.goto(
		`/#/a/${encodeURIComponent(await agentId(request, "name=codex@apparish"))}`,
	);
	await expect(browser.locator(".d-session-head .usage-agent")).toContainText(
		/Context: \d+% used/,
	);
	await openHeaderDetails(browser);
	await browser.locator(".d-session-head .usage-agent button").click();
	await expect(screen.getByLabel("Session tokens")).toContainText(
		"Cache writes",
	);
});

test("a harness with no usage in the new period stays visible in the filter", async ({
	browser,
	screen,
}) => {
	let empty = false;
	await browser.route("**/api/v1/usage?*", async (r) => {
		const res = await r.fetch();
		const report: UsageReport = await res.json();
		if (empty) {
			report.rows = report.rows.filter((row) => row.harness !== "codex");
			report.limits = report.limits?.filter((l) => l.harness !== "codex");
		}
		await r.fulfill({
			status: res.status,
			headers: res.headers,
			json: report as never,
		});
	});
	await ready(browser);
	await browser.evaluate(() => {
		location.hash = "#/usage";
		return null;
	});
	const u = screen.getByRole("main", { name: "Usage" });
	const harness = u.getByRole("combobox", { name: "Harness" });
	await harness.selectOption({ value: "codex" });
	empty = true;
	await browser
		.locator(".usage-seg-period")
		.getByRole("radio", { name: "90d" })
		.click();
	await expect(browser.locator('[data-state="empty"]')).toBeVisible();
	await expect(harness).toHaveValue("codex");
	await harness.selectOption({ value: "" });
	await expect(
		browser.locator(".usage-breakdown .usage-row").first(),
	).toBeVisible();
});

test("a price typed for one model does not move to another model", async ({
	browser,
	screen,
}) => {
	await browser.route("**/api/v1/usage?*", async (r) => {
		const res = await r.fetch();
		const report: UsageReport = await res.json();
		const row = report.rows[0]!;
		report.rows.push(
			{ ...row, model: "alpha-1", cost: null },
			{ ...row, model: "beta-1", cost: null },
		);
		await r.fulfill({
			status: res.status,
			headers: res.headers,
			json: report as never,
		});
	});
	await ready(browser);
	await browser.evaluate(() => {
		location.hash = "#/usage";
		return null;
	});
	await screen.getByRole("button", { name: "Model prices" }).click();
	const sheet = screen.getByRole("dialog", { name: "Model prices" });
	await sheet.getByRole("button", { name: "alpha-1" }).click();
	const input = sheet.getByLabel("Input");
	await input.fill("7");
	await sheet.getByRole("button", { name: "beta-1" }).click();
	await expect(sheet.getByRole("form", { name: /beta-1/ })).toBeVisible();
	await expect(input).toHaveValue("");
});

test("the inspector shows the context the harness reports", async ({
	browser,
	screen,
	request,
}) => {
	const id = await agentId(request, "name=codex@apparish");
	await browser.route(/\/api\/v1\/agents\/[^/]+\/usage$/, async (r) => {
		const res = await r.fetch();
		await r.fulfill({
			status: res.status,
			headers: res.headers,
			json: {
				...((await res.json()) as Record<string, unknown>),
				context: { used: 50_000, window: 400_000 },
			} as never,
		});
	});
	await browser.goto(`/#/a/${encodeURIComponent(id)}`);
	await screen.getByRole("button", { name: "Inspector" }).click();
	await expect(
		screen.getByRole("region", { name: "Context meter" }),
	).toContainText(/Context\s*50\.0k \/ 400\.0k \(13%\)/);
});
