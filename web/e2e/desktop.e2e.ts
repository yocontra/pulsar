import type { Hello } from "../src/api/types.ts";
import {
	agentId,
	allowError,
	describe,
	expect,
	ready,
	test,
} from "./fixtures.ts";
import {
	copies,
	expectToast,
	openAgent,
	recordCopies,
	withMockSession,
} from "./helpers.ts";
import { openContainingWorkGroups, openWorkGroups } from "./work-groups.ts";

describe("desktop", () => {
	test("tree virtualizes, filters, and session renders rich transcript content", async ({
		browser,
	}) => {
		await ready(browser);
		const [studio, apparish] = [
			browser.locator('[data-node="m:studio"]'),
			browser.locator('[data-node="m:studio/p:apparish"]'),
		];
		await expect(studio).toHaveAttribute("aria-expanded", "true");
		await expect(
			browser
				.locator(".tree [data-agent]")
				.filter({ hasText: "apparish-auth" }),
		).toHaveCount(0);
		await browser.locator('[data-node="m:studio/p:apparish"] .chev').click();
		await expect(
			browser
				.locator(".tree [data-agent]")
				.filter({ hasText: "apparish-auth" }),
		).toBeVisible();
		await browser.evaluate(() => {
			const el = document.querySelector(".tree-desktop");
			if (el) el.scrollTop = el.scrollHeight;
			return null;
		});
		await expect
			.poll(() =>
				browser.evaluate<number>(
					() => document.querySelectorAll(".tree-desktop .vrow").length,
				),
			)
			.toBeGreaterThan(10);
		const rows = await browser.locator(".tree-desktop .vrow").count();
		expect(rows).toBeLessThanOrEqual(150);
		await browser.evaluate(() => {
			const el = document.querySelector(".tree-desktop");
			if (el) el.scrollTop = 0;
			return null;
		});
		await browser.locator("#filter").fill("mbp-a");
		await browser.locator('[data-node="m:mbp-a"] .chev').click();
		await expect(
			browser.locator('[data-node^="m:mbp-a/p:"]').first(),
		).toBeVisible();

		await browser.locator("#filter").fill("");
		await browser
			.locator(".tree [data-agent]")
			.filter({ hasText: "apparish-auth" })
			.first()
			.click();
		await expect(browser.locator(".session-header h1")).toHaveText(
			"apparish-auth",
		);
		await expect(browser.locator(".session-header")).toContainText("PR #1402");
		const events = browser.locator(".transcript .ev");
		await expect(events.first()).toBeVisible();
		expect(await events.count()).toBeLessThanOrEqual(300);
		await expect(browser.locator(".load-earlier")).toBeVisible();
		const before = await browser.locator(".transcript").textContent();
		await expect
			.poll(
				async () =>
					(await browser.locator(".transcript").textContent()) !== before,
				{ timeout: 10_000 },
			)
			.toBe(true);
		await openContainingWorkGroups(browser, '.ev.tool[data-tool="Edit"]');
		const edit = browser
			.locator('.ev.tool[data-tool="Edit"]')
			.filter({ hasText: /\.ts/ })
			.first();
		await edit.scrollIntoView();
		await edit.getByRole("button").first().click();
		await expect(
			browser.locator('.ev.tool[data-tool="Edit"] .diff .add').first(),
		).toBeVisible();
		await expect(browser.locator(".ev.peer").first()).toContainText(
			"from codex@apparish",
		);

		const reply = browser
			.locator(".ev.msg")
			.filter({ hasText: "The refresh path races" })
			.first();
		await reply.scrollIntoView();
		await expect(
			browser
				.locator(".ev.msg .ds-code .ds-lc span[style*='--ds-syn']")
				.first(),
		).toBeVisible({ timeout: 15_000 });
		await browser
			.locator('.ev.msg [data-streamdown="mermaid-block"]')
			.first()
			.scrollIntoView();
		await expect(
			browser.locator(".ev.msg svg[aria-roledescription='sequence']").first(),
		).toBeVisible({ timeout: 15_000 });
		await expect(browser.locator(".ev.msg p .katex").first()).toBeVisible({
			timeout: 10_000,
		});
		await expect(
			browser
				.locator(".ev.msg table")
				.filter({ hasText: "10 concurrent requests" })
				.first(),
		).toBeVisible();
		const uImg = browser.locator(".r-user img.transcript-image").first();
		await uImg.scrollIntoView();
		await expect(uImg).toHaveAttribute("src", /^blob:/);
		await expect(
			browser.locator(".tool-images img.transcript-image").last(),
		).toHaveAttribute("src", /^blob:/);
		void apparish;
	});

	test("the tree fills a taller window and scrolls to the focused row", async ({
		browser,
	}) => {
		await browser.setViewport({ width: 1280, height: 400 });
		await ready(browser);
		await expect(browser.locator('[data-node="m:studio"]')).toBeVisible();
		const gap = () =>
			browser.evaluate<number>(() => {
				const el = document.querySelector(".tree-desktop")!;
				const last = [...el.querySelectorAll(".vrow")].at(-1)!;
				const end = Math.min(
					el.getBoundingClientRect().bottom,
					el.querySelector(".tree-inner")!.getBoundingClientRect().bottom,
				);
				return end - last.getBoundingClientRect().bottom;
			});
		await browser.setViewport({ width: 1280, height: 2000 });
		await expect.poll(gap).toBeLessThanOrEqual(1);
		await browser.setViewport({ width: 1280, height: 400 });

		const inView = () =>
			browser.evaluate<boolean>(() => {
				const el = document.querySelector(".tree-desktop")!;
				const row = el.querySelector(".focused")?.closest(".vrow");
				if (!row) return false;
				const [r, t] = [
					row.getBoundingClientRect(),
					el.getBoundingClientRect(),
				];
				return r.top >= t.top - 1 && r.bottom <= t.bottom + 1;
			});
		for (let i = 0; i < 30; i++) await browser.keyboard.press("ArrowDown");
		await expect.poll(inView).toBe(true);
		expect(
			await browser.evaluate<number>(
				() => document.querySelector(".tree-desktop")!.scrollTop,
			),
		).toBeGreaterThan(0);
		for (let i = 0; i < 30; i++) await browser.keyboard.press("ArrowUp");
		await expect.poll(inView).toBe(true);
		await expect
			.poll(() =>
				browser.evaluate<number>(
					() => document.querySelector(".tree-desktop")!.scrollTop,
				),
			)
			.toBe(26);
	});

	test("scoped composer, approval link, header links, and QR modal", async ({
		browser,
		screen,
		request,
	}) => {
		await ready(browser);
		await browser.goto("/#/");
		const studio = browser.locator('[data-node="m:studio"]');
		await expect(studio).toBeVisible();
		await browser.locator('[data-node="m:studio"] .row-main').click();
		await expect(studio).toHaveAttribute("aria-expanded", "false");
		await expect(browser).toHaveURL(/#\/$/);
		await browser.locator('[data-node="m:studio"] .row-main').click();
		await studio
			.getByRole("button", { name: "Message everyone on studio" })
			.click();
		await expect(browser.locator(".scope h1")).toHaveText("Everyone on studio");
		await browser
			.locator('[data-node="m:studio/p:apparish"]')
			.getByRole("button", { name: "Message everyone in apparish" })
			.click();
		await browser
			.locator(".scope .composer-input")
			.fill("main is frozen until tagged");
		await browser.locator(".scope .send-btn").click();
		await screen.getByRole("button", { name: "Confirm send to 8" }).click();
		await expect(browser.locator(".receipts .receipt-summary")).toContainText(
			"delivered",
			{ timeout: 8000 },
		);

		await openAgent(browser, request, "name=apparish-auth", {
			route: "approval",
		});
		await expect(
			browser.locator(".prompt-inline .approval-card"),
		).toBeInViewport();
		await expect(screen.getByRole("dialog")).toHaveCount(0);
		const [meta, repo] = [
			browser.locator(".session-header .d-sh-meta"),
			"https://github.com/acme/apparish",
		];
		for (const [name, href] of [
			["PR #1402", `${repo}/pull/1402`],
			["fix-1378", `${repo}/tree/fix-1378`],
			["apparish", repo],
		] as const)
			await expect(meta.getByRole("link", { name })).toHaveAttribute(
				"href",
				href,
			);
		await screen.getByRole("button", { name: "Open on phone" }).click();
		const modal = screen.getByRole("dialog", { name: "Open on phone" });
		await expect(
			modal.getByRole("img", { name: /^QR code for / }),
		).toBeVisible();
		await expect(modal).toContainText("https://studio.tail1234.ts.net:7337/");
	});

	test("hostile HTML/links render inert, keys buffer pre-load, and failure screens recover", async ({
		browser,
		screen,
		request,
		errors,
	}) => {
		await recordCopies(browser);
		await openAgent(browser, request, "fixture=xss");
		await expect(browser.locator(".transcript .ev").first()).toBeVisible();
		await openWorkGroups(browser, ".transcript");
		await browser.evaluate(() => {
			for (const h of document.querySelectorAll(
				".transcript .ev.tool > .ds-tool-head",
			)) {
				if (h.getAttribute("aria-expanded") !== "true")
					(h as HTMLElement).click();
			}
			return null;
		});
		const t = browser.locator(".transcript");
		await expect(t).toContainText('<svg onload="window.__xss=18"></svg>');
		expect(
			await browser
				.locator(
					".transcript script, .transcript iframe, .transcript style, .transcript form, .transcript marquee, .transcript svg[onload], .transcript [onerror], .transcript [onload], .transcript [onclick], .transcript a[href^='javascript'], .transcript a[href^='data:'], .transcript a[href^='file:']",
				)
				.count(),
		).toBe(0);
		await t.getByRole("button", { name: "compare page" }).click();
		await expectToast(browser, "Path copied");
		expect((await copies(browser)).at(-1)).toBe(
			"/Users/me/demo/.qa/compare.html",
		);
		expect(
			await browser.evaluate<number | null>(
				() => (window as { __xss?: number }).__xss ?? null,
			),
		).toBeNull();
		allowError(errors, /415/);

		let release!: () => void;
		const held = new Promise<void>((r) => {
			release = r;
		});
		await browser.route(/\/_app\/desktopKeys\.[^/]+\.js$/, async (r) => {
			await held;
			await r.continue();
		});
		await browser.goto("/");
		await expect(browser.locator('[data-node="m:studio"]')).toBeVisible();
		await browser.keyboard.press("j");
		await browser.keyboard.press("ControlOrMeta+Shift+B");
		release();
		await expect(browser.locator(".tree .focused")).toHaveCount(1);
		await expect(browser).toHaveURL(/#\/broadcast/);

		await browser.evaluate(() => {
			localStorage.clear();
			Storage.prototype.setItem = () => {};
			indexedDB.deleteDatabase("pulsar.reads");
			return null;
		});
		await browser.route("**/api/v1/**", (r) => r.abort());
		await browser.goto("/");
		await expect(browser.locator("[data-failure=offline] h1")).toHaveText(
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
			await browser.unroute("**/api/v1/**");
			await browser.route("**/api/v1/**", (r) =>
				r.fulfill({ status, body, contentType: "application/json" }),
			);
			await screen.getByRole("button", { name: "Retry" }).click();
			await expect(browser.locator(`[data-failure=${kind}] h1`)).toHaveText(
				heading,
			);
		}
		await browser.unroute("**/api/v1/**");
		await browser.route("**/api/v1/bootstrap*", (r) =>
			r.fulfill({ status: 204, body: "" }),
		);
		await browser.route("**/api/v1/hello", (r) =>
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
		await browser.goto("/");
		await expect(browser.locator(".first-run h1")).toHaveText(
			"Welcome to Pulsar",
		);
		allowError(
			errors,
			/Failed to load resource|ERR_INTERNET_DISCONNECTED|Failed to fetch/,
		);
	});

	test("a plugin that only returns a cleanup keeps its text across renders", async ({
		browser,
		screen,
		request,
	}) => {
		const plugin = `export function setup(web) {
	web.slots.register("composer.left", {
		id: "note",
		mount(el) {
			const input = document.createElement("input");
			input.setAttribute("aria-label", "Plugin note");
			el.append(input);
			return () => input.remove();
		},
	});
}`;
		await browser.route("**/api/plugins/web/extensions", (r) =>
			r.fulfill({
				json: {
					themes: [],
					views: [],
					scripts: [
						{ pluginId: "note", entryUrl: "/note-plugin.js", styleUrls: [] },
					],
				},
			}),
		);
		await browser.route("**/note-plugin.js", (r) =>
			r.fulfill({ contentType: "text/javascript", body: plugin }),
		);
		const id = await agentId(request, "name=apparish-auth machine=studio");
		await browser.goto(`/#/a/${encodeURIComponent(id)}`);
		const note = screen.getByLabel("Plugin note");
		await note.fill("remember this");
		await screen.getByLabel("Expect a reply").click();
		await expect(note).toHaveValue("remember this");
	});

	test("a failed or unrelated save keeps what you typed in settings forms", async ({
		browser,
		screen,
		request,
		errors,
	}) => {
		await withMockSession(browser, request);
		await screen.getByRole("button", { name: "Settings" }).click();
		const sections = screen.getByRole("navigation", {
			name: "Settings sections",
		});
		await sections.getByRole("button", { name: "Agent control" }).click();
		let fail = true;
		await browser.route("**/settings/guardrails*", (r) =>
			fail && r.request.method === "PUT"
				? r.fulfill({ status: 500, json: { error: { message: "no" } } })
				: r.fallback(),
		);
		const pattern = screen.getByLabel("Guardrail pattern");
		const reason = screen.getByLabel("Guardrail reason");
		await pattern.fill("rm -rf /");
		await reason.fill("Too risky");
		const add = screen.getByRole("button", { name: "Add guardrail" });
		await add.click();
		await expect(
			screen.getByText(/Couldn't save the guardrails/),
		).toBeVisible();
		await expect(pattern).toHaveValue("rm -rf /");
		await expect(reason).toHaveValue("Too risky");
		fail = false;
		await add.click();
		await expect(pattern).toHaveValue("");
		await expect(reason).toHaveValue("");

		await sections.getByRole("button", { name: "Integrations" }).click();
		await browser.locator('button[data-provider="linear"]').click();
		await browser.locator('button[data-provider="jira"]').click();
		await screen.getByLabel("Jira API token").fill("jira-secret");
		await screen.getByLabel("Linear API key").fill("lin_api_test");
		await screen.getByRole("button", { name: "Save Linear" }).click();
		await expect
			.poll(() =>
				browser.evaluate<string>(
					() =>
						(
							document.querySelector(
								'input[aria-label="Linear API key"]',
							) as HTMLInputElement | null
						)?.value ?? "missing",
				),
			)
			.toBe("");
		expect(
			await browser.evaluate<string>(
				() =>
					(
						document.querySelector(
							'input[aria-label="Jira API token"]',
						) as HTMLInputElement | null
					)?.value ?? "",
			),
		).toBe("jira-secret");
		allowError(errors, /status of 500/);
	});
});
