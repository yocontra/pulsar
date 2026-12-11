import { expect, ready, test } from "./fixtures.ts";
import { topPage as top } from "./helpers.ts";

function dropNetErrors(errors: string[]) {
	for (let i = errors.length - 1; i >= 0; i--)
		if (/^Failed to load resource: net::/.test(errors[i] ?? ""))
			errors.splice(i, 1);
}

test.describe("tab pages", () => {
	test("Needs You: groups as inset lists; a row opens the approval", async ({
		page,
	}) => {
		await ready(page);
		await page.getByTestId("tab-needs").tap();
		const needs = page.getByTestId("needs");
		const approvals = needs.getByRole("region", { name: "Permissions" });
		await expect(approvals.locator(".k-list")).toBeVisible();
		const row = approvals.locator(".p-attn").first();
		await expect(row).toHaveAttribute("data-agent", /.+/);
		await expect(row.getByRole("button")).toBeVisible();
		await expect(row.locator(".p-row.is-needs .p-title")).not.toBeEmpty();
		const id = await row.getAttribute("data-agent");
		await row.getByRole("button").tap();
		await expect(page).toHaveURL(
			new RegExp(`#/(a|approval)/${encodeURIComponent(id!)}$`),
		);
	});

	test("the activity action sheet owns keyboard focus and the first Back", async ({
		page,
	}) => {
		await ready(page);
		await page.getByTestId("tab-settings").tap();
		const opener = page.locator('[data-setting="agent-activity"]');
		await opener.focus();
		await page.keyboard.press("Enter");
		const sheet = page.getByRole("dialog", {
			name: "When an agent finishes or fails",
		});
		await expect(sheet.getByRole("button").first()).toBeFocused();
		await page.keyboard.press("Shift+Tab");
		await expect(sheet.getByRole("button", { name: "Cancel" })).toBeFocused();
		await page.goBack();
		await expect(sheet).toHaveCount(0);
		await expect(page).toHaveURL(/#\/settings$/);
		await expect(opener).toBeFocused();
		await page.goBack();
		await expect(page.getByTestId("tab-agents")).toHaveAttribute(
			"aria-current",
			"page",
		);
	});

	test("Needs You: the time ends the name's line, the chevron after it", async ({
		page,
	}) => {
		for (const [width, font] of [
			[320, 17],
			[375, 17],
			[430, 17],
			[320, 23],
			[430, 23],
		] as const) {
			await page.setViewportSize({ width, height: 800 });
			await page.goto("/#/needs");
			await page.evaluate(
				(px) =>
					document.documentElement.style.setProperty("font-size", `${px}px`),
				font,
			);
			const rows = page.getByTestId("needs").locator(".p-attn");
			await expect(rows.first()).toBeVisible();
			for (const i of [0, 1, 2]) {
				const where = `${width} px, ${font} px text, row ${i}`;
				const m = await rows.nth(i).evaluate((row) => {
					const box = (sel: string) =>
						row.querySelector(sel)!.getBoundingClientRect();
					const baseline = (sel: string) => {
						const el = row.querySelector(sel)!;
						const walk = document.createTreeWalker(el, NodeFilter.SHOW_TEXT, {
							acceptNode: (n) =>
								n.textContent?.trim()
									? NodeFilter.FILTER_ACCEPT
									: NodeFilter.FILTER_SKIP,
						});
						const text = walk.nextNode()!;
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
						baselines: Math.abs(
							baseline(".p-trail .p-quiet") - baseline(".p-title"),
						),
						timeEnd: t.right,
						timeHeight: t.height,
						chevronX: c.left,
						chevronMid: c.top + c.height / 2,
						lineMid: line.top + line.height / 2,
						lineHeight: line.height,
					};
				});
				expect(m.baselines, where).toBeLessThanOrEqual(1);
				expect(m.timeEnd, where).toBeLessThanOrEqual(m.chevronX);
				expect(m.chevronX - m.timeEnd, where).toBeLessThan(24);
				expect(m.timeHeight, where).toBeLessThan(m.lineHeight + 1);
				expect(Math.abs(m.chevronMid - m.lineMid), where).toBeLessThanOrEqual(
					2,
				);
			}
		}
	});

	test("Needs You: nothing waiting", async ({ page, errors }) => {
		await page.route("**/api/v1/attention**", (r) =>
			r.fulfill({ json: { items: [], total: 0 } }),
		);
		await page.route("**/api/v1/events**", (r) => r.abort());
		await page.goto("/#/needs");
		const empty = page.getByTestId("needs-empty");
		await expect(empty.getByRole("heading")).toHaveText("Nothing needs you.");
		await expect(page.getByTestId("needs").locator(".p-attn")).toHaveCount(0);
		await expect(page.getByTestId("tab-needs")).toHaveAttribute(
			"aria-label",
			"Needs You",
		);
		dropNetErrors(errors);
	});

	test("Settings: every group, Konsta rows and switches, under the CSP", async ({
		page,
	}, info) => {
		await ready(page);
		await page.getByTestId("tab-settings").tap();
		const s = page.getByTestId("settings");
		for (const name of [
			"Prove Human",
			"Appearance",
			"Subagents",
			"Signed-In Browsers",
			"Machines",
			"Agent activity",
			"Usage limits",
			"Diagnostics",
			"About",
		])
			await expect(s.getByRole("region", { name })).toBeVisible();
		await expect(s.getByRole("region", { name: "Appearance" })).toContainText(
			info.project.name === "android" ? "your phone's" : "your iPhone's",
		);
		const sub = s.getByRole("checkbox", {
			name: "Show Idle and Finished Subagents",
		});
		await expect(sub).not.toBeChecked();
		await s.locator('[data-setting="show-finished-subagents"]').tap();
		await expect(sub).toBeChecked();
		await page.reload();
		await expect(
			page
				.getByTestId("settings")
				.getByRole("checkbox", { name: "Show Idle and Finished Subagents" }),
		).toBeChecked();
	});

	test("Settings: an off switch shows 3:1 against its row, light and dark", async ({
		page,
	}, info) => {
		const material = info.project.name === "android";
		await ready(page);
		await page.getByTestId("tab-settings").tap();
		const row = page
			.getByTestId("settings")
			.locator('[data-setting="show-finished-subagents"]');
		await expect(
			row.getByRole("checkbox", { name: "Show Idle and Finished Subagents" }),
		).not.toBeChecked();
		for (const scheme of ["light", "dark"] as const) {
			await page.emulateMedia({ colorScheme: scheme });
			const ratio = await row.evaluate((el, material) => {
				const cv = document.createElement("canvas");
				cv.width = cv.height = 1;
				const cx = cv.getContext("2d")!;
				const rgba = (c: string) => {
					cx.clearRect(0, 0, 1, 1);
					cx.fillStyle = c;
					cx.fillRect(0, 0, 1, 1);
					return [...cx.getImageData(0, 0, 1, 1).data];
				};
				const over = (top: number[], under: number[]) => {
					const a = top[3]! / 255;
					return [0, 1, 2].map((i) => top[i]! * a + under[i]! * (1 - a));
				};
				const behind = (from: Element | null): number[] => {
					const layers: number[][] = [];
					for (let n = from; n; n = n.parentElement) {
						const c = rgba(getComputedStyle(n).backgroundColor);
						if (c[3]! > 0) layers.push(c);
						if (c[3] === 255) break;
					}
					let out = [255, 255, 255];
					for (const l of layers.reverse()) out = over(l, out);
					return out;
				};
				const lum = (c: number[]) => {
					const [r, g, b] = c.map((v) => {
						const x = v / 255;
						return x <= 0.04045 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4;
					});
					return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
				};
				const toggle = el.querySelector(".k-toggle")!;
				const surface = behind(toggle.parentElement);
				const edge = material
					? rgba(getComputedStyle(toggle).borderTopColor)
					: rgba(
							getComputedStyle(toggle.querySelectorAll(":scope > span")[1]!)
								.backgroundColor,
						);
				const a = lum(over(edge, surface));
				const b = lum(surface);
				return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
			}, material);
			expect(
				ratio,
				`${scheme}: off switch against its row`,
			).toBeGreaterThanOrEqual(3);
		}
	});

	test("Diagnostics: pushed from Settings with a back button", async ({
		page,
	}) => {
		await ready(page);
		await page.getByTestId("tab-settings").tap();
		await page.locator('[data-setting="diagnostics"]').tap();
		await expect(page).toHaveURL(/#\/diagnostics$/);
		const d = top(page);
		await expect(d.getByTestId("diagnostics")).toBeVisible();
		await expect(d.locator("ion-title").first()).toHaveText("Diagnostics");
		await expect(d.locator(".diag-machine").first()).toBeVisible();
		await expect(page.getByTestId("tabbar")).not.toBeInViewport();
		await d.locator(".p-back").first().tap();
		await expect(page).toHaveURL(/#\/settings$/);
	});

	test("status screens: offline and the first run", async ({
		page,
		errors,
	}) => {
		await page.route("**/api/v1/**", (r) => r.abort("internetdisconnected"));
		await page.goto("/");
		const f = page.locator("[data-failure=offline]");
		await expect(f.getByRole("alert")).toContainText(
			"Can't Reach Your Machines",
		);
		await expect(f.getByRole("alert")).toContainText(
			"Check that the Tailscale app is on, then try again.",
		);
		await expect(f.getByRole("button", { name: "Try Again" })).toBeVisible();
		await page.unroute("**/api/v1/**");
		await page.route("**/api/v1/hello**", async (r) => {
			const res = await r.fetch();
			await r.fulfill({
				json: { ...(await res.json()), firstRun: true, agents: 0 },
			});
		});
		await page.goto("/");
		const steps = page.getByRole("region", { name: "Get Started" });
		await expect(steps.locator(".k-list-item")).toHaveCount(3);
		await expect(page.getByRole("heading", { level: 1 })).toHaveText(
			"Welcome to Pulsar",
		);
		dropNetErrors(errors);
	});
});
