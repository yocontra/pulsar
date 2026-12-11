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

const expandAuth = async (
	page: import("@playwright/test").Page,
	name = "apparish-auth",
) => {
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
		await expect(apparish).toHaveAttribute("aria-expanded", "false");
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
		await studio.locator(".chev").click();
		await expect(apparish).toHaveCount(0);

		const tree = page.locator(".tree-desktop");
		await tree.evaluate((el) => {
			el.scrollTop = el.scrollHeight;
		});
		await page.waitForTimeout(300);
		const rows = await page.locator(".tree-desktop .vrow").count();
		expect(rows).toBeGreaterThan(10);
		expect(rows).toBeLessThanOrEqual(150);
		await tree.evaluate((el) => {
			el.scrollTop = 0;
		});
		await page.locator("#filter").fill("mbp-a");
		const mbpa = page.locator('[data-node="m:mbp-a"]');
		await expect(mbpa).toBeVisible();
		await mbpa.locator(".chev").click();
		await expect(
			page.locator('[data-node^="m:mbp-a/p:"]').first(),
		).toBeVisible();
	});

	test("agent session streams events, folds tools and thinking", async ({
		page,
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
		expect(await events.count()).toBeLessThanOrEqual(300);
		await expect(page.locator(".ev.thinking").first()).toHaveAttribute(
			"data-state",
			"closed",
		);
		const edit = page
			.locator('.ev.tool[data-tool="Edit"]', { hasText: /\.ts/ })
			.first();
		await openContainingWorkGroups(edit);
		await edit.scrollIntoViewIfNeeded();
		await expect(edit.locator(".tool-summary")).toHaveText(/\+\d+ [-−]\d+/);
		await edit.locator("button").first().click();
		await expect(edit.locator(".diff .add").first()).toBeVisible();
		await expect(edit.locator(".diff .del").first()).toBeVisible();
		await expect(page.locator(".ev.peer").first()).toContainText(
			"from codex@apparish",
		);
		const messageId = await page
			.locator(".ds-turn--assistant:has(.ds-parts p)")
			.last()
			.getAttribute("data-msg-id");
		const turn = page.locator(`[data-msg-id=${JSON.stringify(messageId)}]`);
		await turn.click({ button: "right", position: { x: 40, y: 10 } });
		const mi = page.getByRole("menuitem", {
			name: "Copy message",
			exact: true,
		});
		await expect(mi).toBeVisible();
		await page.keyboard.press("Escape");
		await expect(mi).toHaveCount(0);
	});

	test("rich content: highlighted code, mermaid, math, table, images", async ({
		page,
		request,
	}) => {
		await openAgent(page, request, "name=apparish-auth");
		const reply = page
			.locator(".ev.msg", { hasText: "The refresh path races" })
			.first();
		await reply.waitFor({ state: "attached" });
		await page.getByRole("log", { name: /Conversation with/ }).hover();
		await page.mouse.wheel(0, -500);
		await expect(
			page.getByRole("button", { name: "Jump to latest" }),
		).toBeVisible();
		await reply.scrollIntoViewIfNeeded();
		await expect(
			reply
				.locator(".ds-code", { hasText: "getSession" })
				.locator(".ds-lc span[style*='--ds-syn']")
				.first(),
		).toBeVisible({ timeout: 15_000 });
		const kinds = ["sequence", "flowchart-v2", "pie", "mindmap"] as const;
		for (const [idx, kind] of kinds.entries()) {
			await reply
				.locator('[data-streamdown="mermaid-block"]')
				.nth(idx)
				.scrollIntoViewIfNeeded();
			await expect(
				reply.locator(`svg[aria-roledescription='${kind}']`),
			).toBeVisible({ timeout: 15_000 });
		}
		await expect(
			reply.locator("svg[aria-roledescription='sequence'] style"),
		).toHaveCount(0);
		const inline = reply.locator("p", { hasText: "the retry count grows" });
		await expect(inline.locator(".katex")).toHaveCount(1, { timeout: 10_000 });
		await expect(inline).toContainText("costs $5 and $6 per seat");
		await expect(reply.locator("table")).toContainText(
			"10 concurrent requests",
		);
		const userImage = page.locator(".r-user img.transcript-image").first();
		await userImage.scrollIntoViewIfNeeded();
		await expect(userImage).toHaveAttribute("src", /^blob:/);
		await expect(
			page.locator(".tool-images img.transcript-image").last(),
		).toHaveAttribute("src", /^blob:/);
		await expect(page.locator(".transcript")).not.toContainText("[image]");
	});

	test("palette has no Ask mode, #/ask lands on Home, and paste keeps text", async ({
		page,
	}) => {
		await ready(page);
		await page.keyboard.press("ControlOrMeta+K");
		const search = page.getByLabel("Search", { exact: true });
		await expect(search).toBeFocused();
		await expect(page.getByRole("radiogroup", { name: "Mode" })).toHaveCount(0);
		await page.keyboard.press("Escape");
		await page.goto("/#/ask");
		await expect(page.locator('[data-node="m:studio"]')).toBeVisible();
		await expandAuth(page, "codex@apparish");
		const cancelled = await page.locator(".composer-input").evaluate((el) => {
			const dt = new DataTransfer();
			dt.setData("text/plain", "hello");
			dt.items.add(new File(["x"], "cell.png", { type: "image/png" }));
			const e = new ClipboardEvent("paste", {
				clipboardData: dt,
				bubbles: true,
				cancelable: true,
			});
			el.dispatchEvent(e);
			return e.defaultPrevented;
		});
		expect(cancelled).toBe(false);
	});

	test("machine and project rows open a scoped composer", async ({ page }) => {
		await ready(page);
		await page.locator('[data-node="m:studio"] .row-main').click();
		await expect(page.locator(".scope h1")).toHaveText("Everyone on studio");
		await expect(page.locator(".selector-line")).toHaveText("machine=studio");
		await expect(page.locator(".scope .pane-title")).toContainText(
			"43 agents on 1 machine",
		);
		await page.locator('[data-node="m:studio/p:apparish"] .row-main').click();
		await expect(page.locator(".scope h1")).toHaveText(
			"Everyone in apparish on studio",
		);
		await page.locator(".scope .composer-input").fill("draft");
		await page.getByRole("radio", { name: /On all \d+ machines/ }).click();
		await expect(page.locator(".selector-line")).toHaveText("project=apparish");
		await expect(page.locator(".scope .composer-input")).toHaveValue("");
		await page.getByRole("radio", { name: "on studio" }).click();
		await expect(page.locator(".scope .composer-input")).toHaveValue("draft");
		await page
			.locator(".scope .composer-input")
			.fill("main is frozen until the release is tagged");
		await page.locator(".scope .send-btn").click();
		await expect(page.locator(".confirm-inline")).toContainText(
			"Send to 8 agents on studio?",
		);
		await page.getByRole("button", { name: "Confirm send to 8" }).click();
		await expect(page.locator(".receipts .receipt-summary")).toContainText(
			"delivered",
			{ timeout: 8000 },
		);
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
		for (const head of await page
			.locator(".transcript .ev.tool > .ds-tool-head:visible")
			.all())
			if ((await head.getAttribute("aria-expanded")) !== "true")
				await head.click();

		const t = page.locator(".transcript");
		await expect(t).toContainText("please render me as text");
		await expect(t).toContainText('<svg onload="window.__xss=18"></svg>');
		await expect(page.locator(".session-header h1")).toHaveText(
			'xss<img src=x onerror="window.__xss=1">',
		);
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
		const spec = t.getByRole("link", { name: "the spec" });
		await expect(spec).toHaveAttribute("href", "https://example.com/spec?x=1");
		await expect(spec).toHaveAttribute("rel", "noopener noreferrer");
		expect(
			await t
				.locator(
					'a[href*="/Users/"], a[href*="notes.md"], a[href^="file:"], a[href^="javascript"], a[href^="data:"]',
				)
				.count(),
		).toBe(0);
		const ref = t.getByRole("button", { name: "compare page" });
		await expect(ref).toHaveAttribute(
			"title",
			"Copy /Users/me/demo/.qa/compare.html",
		);
		const before = page.url();
		await ref.click();
		await expectToast(page, "Path copied");
		expect((await copies(page)).at(-1)).toBe("/Users/me/demo/.qa/compare.html");
		expect(page.url()).toBe(before);
		expect(await page.locator('img[src*="evil.example"]').count()).toBe(0);
		expect(
			await t
				.locator("img")
				.evaluateAll(
					(imgs) =>
						imgs.filter(
							(i) =>
								!/^(blob:|data:image\/)/.test(
									(i as HTMLImageElement).getAttribute("src") ?? "",
								),
						).length,
				),
		).toBe(0);
		expect(
			await page.evaluate(() => (window as { __xss?: number }).__xss),
		).toBeUndefined();
		expect(errors.filter((e) => !/415/.test(e))).toEqual([]);
		errors.length = 0;
	});

	test("keyboard navigation, shortcut guard, and pre-load key buffering", async ({
		page,
	}) => {
		let release!: () => void;
		const held = new Promise<void>((r) => {
			release = r;
		});
		await page.route(/\/_app\/desktopKeys\.[^/]+\.js$/, async (route) => {
			await held;
			await route.continue();
		});
		await page.goto("/");
		await expect(page.locator('[data-node="m:studio"]')).toBeVisible();
		await page.keyboard.press("j");
		await page.keyboard.press("ControlOrMeta+Shift+B");
		await expect(page.locator(".tree .focused")).toHaveCount(0);
		release();
		await expect(page.locator(".tree .focused")).toHaveCount(1);
		await expect(page).toHaveURL(/#\/broadcast/);
		await page.goto("/#/");
		await page.keyboard.press("?");
		await expect(
			page.getByRole("dialog", { name: "Keyboard shortcuts" }),
		).toBeVisible();
		await page.keyboard.press("Escape");
		await page.keyboard.press("ControlOrMeta+k");
		const palette = page.getByRole("dialog", { name: "Search the pool" });
		await palette.getByLabel("Search").fill("mbp");
		await expect(page.locator(".palette-list .row").first()).toBeVisible();
		await page.keyboard.press("Escape");
		await page.getByRole("button", { name: "Settings", exact: true }).click();
		const settings = page.getByRole("dialog", { name: "Settings" });
		await page.keyboard.press("?");
		await expect(
			page.getByRole("dialog", { name: "Keyboard shortcuts" }),
		).toHaveCount(0);
		await page.keyboard.press("Escape");
		await expect(settings).toHaveCount(0);
		await page.locator('[data-node="m:studio"]').click({ button: "right" });
		await expect(page.locator(".context-menu")).toBeVisible();
		await page.keyboard.press("Escape");
		await expect(page.locator(".context-menu")).toHaveCount(0);
	});

	test("an approval link opens the session at its inline card, focused (no dialog)", async ({
		page,
		request,
	}) => {
		const id = await openAgent(page, request, "name=apparish-auth", {
			route: "approval",
		});
		const card = page.locator(".prompt-inline .approval-card");
		await expect(card).toBeInViewport();
		await expect(page.getByRole("dialog")).toHaveCount(0);
		await expect
			.poll(() =>
				page.evaluate(
					() => !!document.activeElement?.closest(".prompt-inline"),
				),
			)
			.toBe(true);
		await page.evaluate(() => {
			location.hash = "#/";
		});
		await expect(card).toHaveCount(0);
		await page.clock.install();
		await expandAuth(page);
		await expect(page).toHaveURL(new RegExp(`#/a/${encodeURIComponent(id)}$`));
		await expect(card).toBeVisible();
		await page.clock.runFor(1500);
		expect(await page.locator(".prompt-inline:focus-within").count()).toBe(0);
	});

	test("session header links repo/branch/PR and QR modal shows URL", async ({
		page,
		request,
	}) => {
		await openAgent(page, request, "name=apparish-auth");
		const meta = page.locator(".session-header .d-sh-meta");
		const repo = "https://github.com/acme/apparish";
		for (const [name, href] of [
			["PR #1402", `${repo}/pull/1402`],
			["fix-1378", `${repo}/tree/fix-1378`],
			["apparish", repo],
		] as const) {
			const a = meta.getByRole("link", { name, exact: true });
			await expect(a).toHaveAttribute("href", href);
			await expect(a).toHaveAttribute("rel", "noopener noreferrer");
		}
		await openAgent(page, request, "project=ember");
		await expect(meta).toContainText("ember");
		await expect(meta.getByRole("link")).toHaveCount(0);
		await page.getByRole("button", { name: "Open on phone" }).click();
		const modal = page.getByRole("dialog", { name: "Open on phone" });
		await expect(
			modal.getByRole("img", { name: /^QR code for/ }).locator("path"),
		).toHaveAttribute("d", /M\d/);
		await expect(modal).toContainText("https://studio.tail1234.ts.net:7337/");
	});

	test("failure screens: off tailnet, daemon down, wrong account, first run", async ({
		page,
		errors,
	}) => {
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
	expect(conflict.count).toBeGreaterThan(25);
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

test("pushed messages render author identity without wire framing", async ({
	page,
	request,
}) => {
	await openAgent(page, request, "name=omp@apparish machine=studio");
	const t = page.locator(".transcript");
	const op = t.locator('[data-pulsar-id="m_op1"]');
	await expect(op).toHaveClass(/ds-turn--user/);
	await expect(op.locator(".ds-author-name")).toHaveText("Ada Lovelace");
	await expect(op.locator(".ds-author-via")).toHaveText("via Pulsar on studio");
	await expect(
		t.locator('[data-pulsar-id="m_app1"] .ds-author-name'),
	).toHaveText("From the Pulsar app (not verified)");
	await expect(
		t.locator('[data-pulsar-id="m_ag1"] .ds-author-name'),
	).toHaveText("codex@apparish");
	for (const frame of ["[human operator", "[pulsar]", "respond m_"])
		await expect(t).not.toContainText(frame);
});

test.describe("service worker", () => {
	test.use({ serviceWorkers: "allow" });
	test("caches the static shell only, never API responses", async ({
		page,
	}) => {
		await page.goto("/");
		await expect(page.locator('[data-node="m:studio"]')).toBeVisible();
		await page.evaluate(() => navigator.serviceWorker.ready);
		await page.reload();
		await expect(page.locator('[data-node="m:studio"]')).toBeVisible();
		const cached = await page.evaluate(async () => {
			const urls: string[] = [];
			for (const name of await caches.keys()) {
				const c = await caches.open(name);
				for (const r of await c.keys()) urls.push(new URL(r.url).pathname);
			}
			return urls;
		});
		expect(cached.length).toBeGreaterThan(0);
		expect(cached.filter((u) => u.startsWith("/api/"))).toEqual([]);
	});
});
