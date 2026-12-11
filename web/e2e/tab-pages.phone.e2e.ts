import { expect, ready, test } from "./fixtures.ts";
import { topPage as top } from "./helpers.ts";

function dropNetErrors(errors: string[]) {
	for (let i = errors.length - 1; i >= 0; i--)
		if (/^Failed to load resource: net::/.test(errors[i] ?? ""))
			errors.splice(i, 1);
}

test.describe("tab pages", () => {
	test("Needs You: rows align, open approvals, and show empty state", async ({
		page,
		errors,
	}) => {
		await ready(page);
		await page.getByTestId("tab-needs").tap();
		const needs = page.getByTestId("needs");
		const approvals = needs.getByRole("region", { name: "Permissions" });
		await expect(approvals.locator(".k-list")).toBeVisible();
		const row = approvals.locator(".p-attn").first();
		await expect(row).toHaveAttribute("data-agent", /.+/);
		const id = await row.getAttribute("data-agent");

		for (const [width, font] of [
			[320, 23],
			[430, 17],
		] as const) {
			await page.setViewportSize({ width, height: 800 });
			await page.evaluate(
				(px) =>
					document.documentElement.style.setProperty("font-size", `${px}px`),
				font,
			);
			const m = await row.evaluate((r) => {
				const box = (sel: string) =>
					r.querySelector(sel)!.getBoundingClientRect();
				const base = (sel: string) => {
					const el = r.querySelector(sel)!;
					const text = document
						.createTreeWalker(el, NodeFilter.SHOW_TEXT, {
							acceptNode: (n) =>
								n.textContent?.trim()
									? NodeFilter.FILTER_ACCEPT
									: NodeFilter.FILTER_SKIP,
						})
						.nextNode()!;
					const wrap = document.createElement("span");
					const probe = document.createElement("span");
					probe.style.cssText =
						"display:inline-block;width:0;height:0;vertical-align:baseline";
					text.parentNode!.insertBefore(wrap, text);
					wrap.append(probe, text);
					const y = probe.getBoundingClientRect().top;
					wrap.replaceWith(text);
					return y;
				};
				const t = box(".p-trail .p-quiet");
				const c = box(".p-attn-wrap > svg");
				const line = box(".p-line1");
				return {
					baselines: Math.abs(base(".p-trail .p-quiet") - base(".p-title")),
					timeEnd: t.right,
					chevronX: c.left,
					chevronMid: c.top + c.height / 2,
					lineMid: line.top + line.height / 2,
				};
			});
			expect(m.baselines).toBeLessThanOrEqual(1);
			expect(m.timeEnd).toBeLessThanOrEqual(m.chevronX);
			expect(Math.abs(m.chevronMid - m.lineMid)).toBeLessThanOrEqual(2);
		}
		await row.getByRole("button").tap();
		await expect(page).toHaveURL(
			new RegExp(`#/(a|approval)/${encodeURIComponent(id!)}$`),
		);

		await page.route("**/api/v1/attention**", (r) =>
			r.fulfill({ json: { items: [], total: 0 } }),
		);
		await page.route("**/api/v1/events**", (r) => r.abort());
		await page.goto("/#/needs");
		await expect(
			page.getByTestId("needs-empty").getByRole("heading"),
		).toHaveText("Nothing needs you.");
		dropNetErrors(errors);
	});

	test("Settings: activity sheet focus/back, switch contrast, persistence, and Diagnostics push", async ({
		page,
	}, info) => {
		const material = info.project.name === "android";
		await ready(page);
		await page.getByTestId("tab-settings").tap();
		const s = page.getByTestId("settings");
		for (const name of [
			"Prove Human",
			"Appearance",
			"Subagents",
			"Diagnostics",
			"About",
		])
			await expect(s.getByRole("region", { name })).toBeVisible();

		const opener = page.locator('[data-setting="agent-activity"]');
		await opener.focus();
		await page.keyboard.press("Enter");
		const sheet = page.getByRole("dialog", {
			name: "When an agent finishes or fails",
		});
		await expect(sheet.getByRole("button").first()).toBeFocused();
		await page.goBack();
		await expect(sheet).toHaveCount(0);
		await expect(opener).toBeFocused();

		const row = s.locator('[data-setting="show-finished-subagents"]');
		for (const scheme of ["light", "dark"] as const) {
			await page.emulateMedia({ colorScheme: scheme });
			const ratio = await row.evaluate((el, mat) => {
				const cv = document.createElement("canvas");
				cv.width = cv.height = 1;
				const cx = cv.getContext("2d")!;
				const rgba = (c: string) => {
					cx.clearRect(0, 0, 1, 1);
					cx.fillStyle = c;
					cx.fillRect(0, 0, 1, 1);
					return [...cx.getImageData(0, 0, 1, 1).data];
				};
				const over = (t: number[], u: number[]) =>
					[0, 1, 2].map(
						(i) => (t[i]! * t[3]!) / 255 + u[i]! * (1 - t[3]! / 255),
					);
				const lum = (c: number[]) => {
					const [r, g, b] = c.map((v) => {
						const x = v / 255;
						return x <= 0.04045 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4;
					});
					return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
				};
				const layers: number[][] = [];
				const toggle = el.querySelector(".k-toggle")!;
				for (let n = toggle.parentElement; n; n = n.parentElement) {
					const c = rgba(getComputedStyle(n).backgroundColor);
					if (c[3]! > 0) layers.push(c);
					if (c[3] === 255) break;
				}
				let surf = [255, 255, 255];
				for (const l of layers.reverse()) surf = over(l, surf);
				const edge = mat
					? rgba(getComputedStyle(toggle).borderTopColor)
					: rgba(
							getComputedStyle(toggle.querySelectorAll(":scope > span")[1]!)
								.backgroundColor,
						);
				const [a, b] = [lum(over(edge, surf)), lum(surf)].sort((x, y) => y - x);
				return (a! + 0.05) / (b! + 0.05);
			}, material);
			expect(ratio, scheme).toBeGreaterThanOrEqual(3);
		}
		await row.tap();
		await expect(
			row.getByRole("checkbox", { name: "Show Idle and Finished Subagents" }),
		).toBeChecked();
		await page.reload();
		await expect(
			page
				.getByTestId("settings")
				.getByRole("checkbox", { name: "Show Idle and Finished Subagents" }),
		).toBeChecked();

		await page.locator('[data-setting="diagnostics"]').tap();
		await expect(page).toHaveURL(/#\/diagnostics$/);
		await expect(top(page).getByTestId("diagnostics")).toBeVisible();
		await top(page).locator(".p-back").first().tap();
		await expect(page).toHaveURL(/#\/settings$/);
	});

	test("status screens: offline and the first run", async ({
		page,
		errors,
	}) => {
		await page.route("**/api/v1/**", (r) => r.abort("internetdisconnected"));
		await page.goto("/");
		await expect(
			page.locator("[data-failure=offline]").getByRole("alert"),
		).toContainText("Can't Reach Your Machines");
		await page.unroute("**/api/v1/**");
		await page.route("**/api/v1/hello**", async (r) => {
			const res = await r.fetch();
			await r.fulfill({
				json: { ...(await res.json()), firstRun: true, agents: 0 },
			});
		});
		await page.goto("/");
		await expect(page.getByRole("heading", { level: 1 })).toHaveText(
			"Welcome to Pulsar",
		);
		dropNetErrors(errors);
	});
});
