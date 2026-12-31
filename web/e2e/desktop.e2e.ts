import type { Hello } from "../src/api/types.ts";
import { expect, ready, test } from "./fixtures.ts";
import { copies, expectToast, openAgent, recordCopies } from "./helpers.ts";
import { openContainingWorkGroups, openWorkGroups } from "./work-groups.ts";

test.describe("desktop", () => {
	test("tree virtualizes, filters, and session renders rich transcript content", async ({
		page,
	}) => {
		await ready(page);
		const [studio, apparish] = [
			page.locator('[data-node="m:studio"]'),
			page.locator('[data-node="m:studio/p:apparish"]'),
		];
		await expect(studio).toHaveAttribute("aria-expanded", "true");
		await expect(
			page.locator(".tree [data-agent]", { hasText: "apparish-auth" }),
		).toHaveCount(0);
		await apparish.locator(".chev").click();
		await expect(
			page.locator(".tree [data-agent]", { hasText: "apparish-auth" }),
		).toBeVisible();
		const tree = page.locator(".tree-desktop");
		await tree.evaluate((el) => (el.scrollTop = el.scrollHeight));
		await page.waitForTimeout(300);
		const rows = await page.locator(".tree-desktop .vrow").count();
		expect(rows).toBeGreaterThan(10);
		expect(rows).toBeLessThanOrEqual(150);
		await tree.evaluate((el) => (el.scrollTop = 0));
		await page.locator("#filter").fill("mbp-a");
		await page.locator('[data-node="m:mbp-a"] .chev').click();
		await expect(
			page.locator('[data-node^="m:mbp-a/p:"]').first(),
		).toBeVisible();

		await page.locator("#filter").fill("");
		await page
			.locator(".tree [data-agent]", { hasText: "apparish-auth" })
			.first()
			.click();
		await expect(page.locator(".session-header h1")).toHaveText(
			"apparish-auth",
		);
		await expect(page.locator(".session-header")).toContainText("PR #1402");
		const events = page.locator(".transcript .ev");
		await expect(events.filter({ visible: true }).first()).toBeVisible();
		expect(await events.count()).toBeLessThanOrEqual(300);
		await expect(page.locator(".load-earlier")).toBeVisible();
		const before = await page.locator(".transcript").textContent();
		await expect
			.poll(
				async () =>
					(await page.locator(".transcript").textContent()) !== before,
				{ timeout: 10_000 },
			)
			.toBe(true);
		const edit = page
			.locator('.ev.tool[data-tool="Edit"]', { hasText: /\.ts/ })
			.first();
		await openContainingWorkGroups(edit);
		await edit.scrollIntoViewIfNeeded();
		await edit.locator("button").first().click();
		await expect(edit.locator(".diff .add").first()).toBeVisible();
		await expect(page.locator(".ev.peer").first()).toContainText(
			"from codex@apparish",
		);

		const reply = page
			.locator(".ev.msg", { hasText: "The refresh path races" })
			.first();
		await reply.scrollIntoViewIfNeeded();
		await expect(
			reply
				.locator(".ds-code", { hasText: "getSession" })
				.locator(".ds-lc span[style*='--ds-syn']")
				.first(),
		).toBeVisible({ timeout: 15_000 });
		await reply
			.locator('[data-streamdown="mermaid-block"]')
			.first()
			.scrollIntoViewIfNeeded();
		await expect(
			reply.locator("svg[aria-roledescription='sequence']"),
		).toBeVisible({ timeout: 15_000 });
		await expect(
			reply
				.locator("p", { hasText: "the retry count grows" })
				.locator(".katex"),
		).toHaveCount(1, { timeout: 10_000 });
		await expect(reply.locator("table")).toContainText(
			"10 concurrent requests",
		);
		const uImg = page.locator(".r-user img.transcript-image").first();
		await uImg.scrollIntoViewIfNeeded();
		await expect(uImg).toHaveAttribute("src", /^blob:/);
		await expect(
			page.locator(".tool-images img.transcript-image").last(),
		).toHaveAttribute("src", /^blob:/);
	});

	test("the tree fills a taller window and scrolls to the focused row", async ({
		page,
	}) => {
		await page.setViewportSize({ width: 1280, height: 400 });
		await ready(page);
		const tree = page.locator(".tree-desktop");
		await expect(page.locator('[data-node="m:studio"]')).toBeVisible();
		const gap = () =>
			tree.evaluate((el) => {
				const last = [...el.querySelectorAll(".vrow")].at(-1)!;
				const end = Math.min(
					el.getBoundingClientRect().bottom,
					el.querySelector(".tree-inner")!.getBoundingClientRect().bottom,
				);
				return end - last.getBoundingClientRect().bottom;
			});
		// Taller than the rows that are kept ready outside the view.
		await page.setViewportSize({ width: 1280, height: 2000 });
		await expect.poll(gap).toBeLessThanOrEqual(1);
		await page.setViewportSize({ width: 1280, height: 400 });

		const inView = () =>
			tree.evaluate((el) => {
				const row = el.querySelector(".focused")?.closest(".vrow");
				if (!row) return false;
				const [r, t] = [
					row.getBoundingClientRect(),
					el.getBoundingClientRect(),
				];
				return r.top >= t.top - 1 && r.bottom <= t.bottom + 1;
			});
		for (let i = 0; i < 30; i++) await page.keyboard.press("ArrowDown");
		await expect.poll(inView).toBe(true);
		expect(await tree.evaluate((el) => el.scrollTop)).toBeGreaterThan(0);
		for (let i = 0; i < 30; i++) await page.keyboard.press("ArrowUp");
		await expect.poll(inView).toBe(true);
		// The first section title is above the first row that takes focus.
		await expect.poll(() => tree.evaluate((el) => el.scrollTop)).toBe(26);
	});

	test("scoped composer, approval link, header links, and QR modal", async ({
		page,
		request,
	}) => {
		await ready(page);
		await page.goto("/#/");
		await expect(page.locator('[data-node="m:studio"]')).toBeVisible();
		const studio = page.locator('[data-node="m:studio"]');
		await studio.locator(".row-main").click();
		await expect(studio).toHaveAttribute("aria-expanded", "false");
		await expect(page).toHaveURL(/#\/$/);
		await studio.locator(".row-main").click();
		await studio
			.getByRole("button", { name: "Message everyone on studio" })
			.click();
		await expect(page.locator(".scope h1")).toHaveText("Everyone on studio");
		await page
			.locator('[data-node="m:studio/p:apparish"]')
			.getByRole("button", { name: "Message everyone in apparish" })
			.click();
		await page
			.locator(".scope .composer-input")
			.fill("main is frozen until tagged");
		await page.locator(".scope .send-btn").click();
		await page.getByRole("button", { name: "Confirm send to 8" }).click();
		await expect(page.locator(".receipts .receipt-summary")).toContainText(
			"delivered",
			{ timeout: 8000 },
		);

		await openAgent(page, request, "name=apparish-auth", { route: "approval" });
		await expect(
			page.locator(".prompt-inline .approval-card"),
		).toBeInViewport();
		await expect(page.getByRole("dialog")).toHaveCount(0);
		const [meta, repo] = [
			page.locator(".session-header .d-sh-meta"),
			"https://github.com/acme/apparish",
		];
		for (const [name, href] of [
			["PR #1402", `${repo}/pull/1402`],
			["fix-1378", `${repo}/tree/fix-1378`],
			["apparish", repo],
		] as const)
			await expect(
				meta.getByRole("link", { name, exact: true }),
			).toHaveAttribute("href", href);
		await page.getByRole("button", { name: "Open on phone" }).click();
		const modal = page.getByRole("dialog", { name: "Open on phone" });
		await expect(
			modal.getByRole("img", { name: /^QR code for/ }).locator("path"),
		).toHaveAttribute("d", /M\d/);
		await expect(modal).toContainText("https://studio.tail1234.ts.net:7337/");
	});

	test("hostile HTML/links render inert, keys buffer pre-load, and failure screens recover", async ({
		page,
		request,
		errors,
	}) => {
		await recordCopies(page);
		await openAgent(page, request, "fixture=xss");
		await expect(page.locator(".transcript .ev:visible").first()).toBeVisible();
		await openWorkGroups(page.locator(".transcript").first());
		for (const h of await page
			.locator(".transcript .ev.tool > .ds-tool-head:visible")
			.all())
			if ((await h.getAttribute("aria-expanded")) !== "true") await h.click();
		const t = page.locator(".transcript");
		await expect(t).toContainText('<svg onload="window.__xss=18"></svg>');
		expect(
			await t
				.locator(
					"script, iframe, style, form, marquee, svg[onload], [onerror], [onload], [onclick], a[href^='javascript'], a[href^='data:'], a[href^='file:']",
				)
				.count(),
		).toBe(0);
		await t.getByRole("button", { name: "compare page" }).click();
		await expectToast(page, "Path copied");
		expect((await copies(page)).at(-1)).toBe("/Users/me/demo/.qa/compare.html");
		expect(
			await page.evaluate(() => (window as { __xss?: number }).__xss),
		).toBeUndefined();
		expect(errors.filter((e) => !/415/.test(e))).toEqual([]);
		errors.length = 0;

		let release!: () => void;
		const held = new Promise<void>((r) => {
			release = r;
		});
		await page.route(/\/_app\/desktopKeys\.[^/]+\.js$/, async (r) => {
			await held;
			await r.continue();
		});
		await page.goto("/");
		await expect(page.locator('[data-node="m:studio"]')).toBeVisible();
		await page.keyboard.press("j");
		await page.keyboard.press("ControlOrMeta+Shift+B");
		release();
		await expect(page.locator(".tree .focused")).toHaveCount(1);
		await expect(page).toHaveURL(/#\/broadcast/);

		// A browser with nothing saved: with saved data the app shows that data
		// and not a failure screen. The app saves its snapshot on a timer, so
		// stop writes from this document, or a save after the clear wins.
		await page.evaluate(() => {
			localStorage.clear();
			Storage.prototype.setItem = () => {};
			indexedDB.deleteDatabase("pulsar.reads");
		});
		await page.route("**/api/v1/**", (r) => r.abort("internetdisconnected"));
		await page.goto("/");
		await expect(page.locator("[data-failure=offline] h1")).toHaveText(
			"Can't reach your pool",
		);
		for (const [status, body, kind, heading] of [
			[502, "{}", "daemon-down", "Pulsar isn't running on that machine"],
			[
				403,
				'{"error":"not the pool owner"}',
				"forbidden",
				"Wrong Tailscale account",
			],
		] as const) {
			await page.unroute("**/api/v1/**");
			await page.route("**/api/v1/**", (r) =>
				r.fulfill({ status, body, contentType: "application/json" }),
			);
			await page.getByRole("button", { name: "Retry" }).click();
			await expect(page.locator(`[data-failure=${kind}] h1`)).toHaveText(
				heading,
			);
		}
		await page.unroute("**/api/v1/**");
		await page.route("**/api/v1/hello", (r) =>
			r.fulfill({
				json: {
					version: "2.0.0",
					machineId: "m1",
					machine: "studio",
					fedProtocol: [1, 1],
					features: ["tree", "facets", "send", "events"],
					you: { login: "you", node: "studio" },
					machines: 1,
					agents: 0,
					appUrl: "https://studio.example.ts.net/",
					firstRun: true,
				} satisfies Hello,
			}),
		);
		await page.goto("/");
		await expect(page.locator(".first-run h1")).toHaveText("Welcome to Pulsar");
		errors.splice(
			0,
			errors.length,
			...errors.filter(
				(e) => !/Failed to load resource|ERR_INTERNET_DISCONNECTED/.test(e),
			),
		);
	});
});
