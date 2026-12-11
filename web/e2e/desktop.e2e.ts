import type { Page } from "@playwright/test";
import type { Hello } from "../src/api/types.ts";
import { expect, ready, test } from "./fixtures.ts";
import {
	apiPost,
	copies,
	expectToast,
	H,
	openAgent,
	recordCopies,
} from "./helpers.ts";
import { openContainingWorkGroups, openWorkGroups } from "./work-groups.ts";

const expandAuth = async (page: Page, name = "apparish-auth") => {
	await ready(page);
	await page.locator('[data-node="m:studio/p:apparish"] .chev').click();
	await page.locator(".tree [data-agent]", { hasText: name }).first().click();
};

test.describe("desktop", () => {
	test("tree expands, collapses, filters, and stays virtualized", async ({
		page,
	}) => {
		await ready(page);
		const studio = page.locator('[data-node="m:studio"]');
		const apparish = page.locator('[data-node="m:studio/p:apparish"]');
		await expect(studio).toHaveAttribute("aria-expanded", "true");
		await expect(
			page.locator("[data-agent]", { hasText: "apparish-auth" }),
		).toHaveCount(0);
		await apparish.locator(".chev").click();
		await expect(
			page.locator(".tree [data-agent]", { hasText: "apparish-auth" }),
		).toBeVisible();
		await apparish.locator(".chev").click();
		await expect(
			page.locator(".tree [data-agent]", { hasText: "apparish-auth" }),
		).toHaveCount(0);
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
	});

	test("session streams events, folds tools, renders rich content, and shows pushed identity", async ({
		page,
		request,
	}) => {
		await expandAuth(page);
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
		await expect(page.locator(".ev.thinking").first()).toHaveAttribute(
			"data-state",
			"closed",
		);
		const edit = page
			.locator('.ev.tool[data-tool="Edit"]', { hasText: /\.ts/ })
			.first();
		await openContainingWorkGroups(edit);
		await edit.scrollIntoViewIfNeeded();
		await edit.locator("button").first().click();
		await expect(edit.locator(".diff .add").first()).toBeVisible();
		await expect(edit.locator(".diff .del").first()).toBeVisible();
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
		for (const kind of ["sequence", "flowchart-v2", "pie", "mindmap"] as const)
			await expect(
				reply.locator(`svg[aria-roledescription='${kind}']`),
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

		await openAgent(page, request, "name=omp@apparish machine=studio");
		const t = page.locator(".transcript");
		await expect(
			t.locator('[data-pulsar-id="m_op1"] .ds-author-name'),
		).toHaveText("Ada Lovelace");
		await expect(
			t.locator('[data-pulsar-id="m_app1"] .ds-author-name'),
		).toHaveText("From the Pulsar app (not verified)");
		await expect(
			t.locator('[data-pulsar-id="m_ag1"] .ds-author-name'),
		).toHaveText("codex@apparish");
		for (const frame of ["[human operator", "[pulsar]", "respond m_"])
			await expect(t).not.toContainText(frame);
	});

	test("palette, scoped composer, approval link, header links, and QR modal", async ({
		page,
		request,
	}) => {
		await ready(page);
		await page.keyboard.press("ControlOrMeta+K");
		await expect(page.getByLabel("Search", { exact: true })).toBeFocused();
		await expect(page.getByRole("radiogroup", { name: "Mode" })).toHaveCount(0);
		await page.keyboard.press("Escape");
		await page.goto("/#/ask");
		await expect(page.locator('[data-node="m:studio"]')).toBeVisible();

		await page.locator('[data-node="m:studio"] .row-main').click();
		await expect(page.locator(".scope h1")).toHaveText("Everyone on studio");
		await page.locator('[data-node="m:studio/p:apparish"] .row-main').click();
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
		const meta = page.locator(".session-header .d-sh-meta");
		const repo = "https://github.com/acme/apparish";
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

	test("hostile markdown, HTML, links and images render inert", async ({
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
				.locator("script, iframe, style, form, marquee, svg[onload]")
				.count(),
		).toBe(0);
		expect(
			await page
				.locator("[onerror], [onload], [onclick], [onmouseover]")
				.count(),
		).toBe(0);
		expect(
			await t
				.locator('a[href^="javascript"], a[href^="data:"], a[href^="file:"]')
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
	});

	test("keyboard nav, pre-load key buffering, and failure screens", async ({
		page,
		errors,
	}) => {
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
		await page.goto("/#/");
		await page.getByRole("button", { name: "Settings", exact: true }).click();
		await page.keyboard.press("?");
		await expect(
			page.getByRole("dialog", { name: "Keyboard shortcuts" }),
		).toHaveCount(0);
		await page.keyboard.press("Escape");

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

test("mock /send follows the daemon's 409 confirm/stale_token contract", async ({
	request,
}) => {
	const body = {
		to: "project=apparish",
		body: "hi",
		priority: "fyi",
		expectReply: false,
	};
	const first = await request.post("/api/v1/send", { headers: H, data: body });
	expect(first.status()).toBe(409);
	const conflict = await first.json();
	expect(conflict.error.code).toBe("confirm");
	await apiPost(request, "/api/v1/send", {
		...body,
		resolveToken: conflict.resolveToken,
	});
	const again = await request.post("/api/v1/send", {
		headers: H,
		data: { ...body, resolveToken: conflict.resolveToken },
	});
	expect(again.status()).toBe(409);
	expect((await again.json()).error.code).toBe("stale_token");
});

test.describe("service worker", () => {
	test.use({ serviceWorkers: "allow" });
	test("caches static shell only, never API responses", async ({ page }) => {
		await page.goto("/");
		await expect(page.locator('[data-node="m:studio"]')).toBeVisible();
		await page.evaluate(() => navigator.serviceWorker.ready);
		await page.reload();
		await expect(page.locator('[data-node="m:studio"]')).toBeVisible();
		const cached = await page.evaluate(async () => {
			const urls: string[] = [];
			for (const name of await caches.keys())
				for (const r of await (await caches.open(name)).keys())
					urls.push(new URL(r.url).pathname);
			return urls;
		});
		expect(cached.length).toBeGreaterThan(0);
		expect(cached.filter((u) => u.startsWith("/api/"))).toEqual([]);
	});
});
