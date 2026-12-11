import type { AgentsPage, Hello } from "../src/api/types.ts";
import { expectCleanCopy } from "./copy.ts";
import {
	addAuthenticator,
	agentId,
	expect,
	localhostBase,
	proveInSheet,
	ready,
	resetPasskeys,
	test,
} from "./fixtures.ts";
import {
	apiGet,
	apiPost,
	copies,
	expectToast,
	H,
	openAgent,
	recordCopies,
	restoreMock,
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
	test("tree expands and collapses, and stays virtualized", async ({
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
		await expect(apparish).toHaveAttribute("aria-expanded", "true");
		await expect(
			page.locator(".tree [data-agent]", { hasText: "apparish-auth" }),
		).toBeVisible();

		await apparish.locator(".chev").click();
		await expect(
			page.locator(".tree [data-agent]", { hasText: "apparish-auth" }),
		).toHaveCount(0);

		await studio.locator(".chev").click();
		await expect(studio).toHaveAttribute("aria-expanded", "false");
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
				{
					timeout: 10_000,
				},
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
		const copy = turn.getByRole("button", {
			name: "Copy message",
			exact: true,
		});
		await expect(copy).toBeAttached();
		await expect
			.poll(async () => {
				await turn.hover();
				return copy.evaluate((b) => getComputedStyle(b.parentElement!).opacity);
			})
			.toBe("1");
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
		for (const kind of ["sequence", "flowchart-v2", "pie", "mindmap"]) {
			const idx = ["sequence", "flowchart-v2", "pie", "mindmap"].indexOf(kind);
			await reply
				.locator('[data-streamdown="mermaid-block"]')
				.nth(idx)
				.scrollIntoViewIfNeeded();
			await expect(
				reply.locator(`svg[aria-roledescription='${kind}']`),
			).toBeVisible({
				timeout: 15_000,
			});
		}
		await expect(
			reply.locator("svg[aria-roledescription='sequence'] style"),
		).toHaveCount(0);
		await expect(reply).toContainText("IDENTIFICATION DIVISION.");
		const inline = reply.locator("p", { hasText: "the retry count grows" });
		await expect(inline.locator(".katex")).toHaveCount(1, { timeout: 10_000 });
		await expect(inline).toContainText("costs $5 and $6 per seat");
		await expect(reply.locator(".katex").first()).toBeVisible({
			timeout: 10_000,
		});
		await expect(reply.locator("table")).toContainText(
			"10 concurrent requests",
		);
		const userImage = page.locator(".r-user img.transcript-image").first();
		await userImage.scrollIntoViewIfNeeded();
		await expect(userImage).toHaveAttribute("src", /^blob:/);
		expect(
			await userImage.evaluate((img: HTMLImageElement) => img.naturalWidth),
		).toBe(320);
		await expect(
			page.locator(".tool-images img.transcript-image").last(),
		).toHaveAttribute("src", /^blob:/);
		await expect(page.locator(".transcript")).not.toContainText("[image]");
	});

	test("stop: confirm, Cmd+., hidden when not stoppable, row menu", async ({
		page,
		request,
	}) => {
		const list = async (selector: string) =>
			(
				await apiGet<AgentsPage>(
					request,
					`/api/v1/agents?selector=${encodeURIComponent(selector)}&limit=500&sort=name`,
				)
			).items;
		const busy = (await list("status=busy")).find(
			(a) => a.canStop && !a.name.startsWith("apparish"),
		)!;
		await ready(page);
		await page.locator('[data-node="m:studio/p:apparish"] .chev').click();
		const studioBusy = (
			await list("machine=studio project=apparish status=busy")
		).find((a) => a.canStop)!;
		await page
			.locator(".tree [data-agent]", { hasText: studioBusy.name })
			.first()
			.click({ button: "right" });
		await page.getByRole("menuitem", { name: "Stop…" }).click();
		const confirm = page.getByRole("alertdialog", { name: "Confirm stop" });
		await expect(confirm).toBeVisible();
		await confirm.getByRole("button", { name: "Cancel" }).click();
		await expect(confirm).toHaveCount(0);

		await page.goto(`/#/a/${encodeURIComponent(busy.id)}`);
		await expect(page.locator(".session-header h1")).toHaveText(busy.name);
		await page.keyboard.press("ControlOrMeta+.");
		await expect(confirm).toBeVisible();
		await confirm.getByRole("button", { name: "Cancel" }).click();

		const cant = (await list("harness=claude status=busy")).find(
			(a) => !a.canStop,
		)!;
		await page.goto(`/#/a/${encodeURIComponent(cant.id)}`);
		await expect(page.locator(".session-header h1")).toHaveText(cant.name);
		await expect(
			page.getByRole("button", { name: "Stop", exact: true }),
		).toHaveCount(0);
		await page.keyboard.press("ControlOrMeta+.");
		await expect(confirm).toHaveCount(0);
	});

	test("the palette has no Ask mode; an old #/ask link lands on Home", async ({
		page,
	}) => {
		await ready(page);
		await page.keyboard.press("ControlOrMeta+K");
		const search = page.getByLabel("Search", { exact: true });
		await expect(search).toBeFocused();
		await expect(page.getByRole("radiogroup", { name: "Mode" })).toHaveCount(0);
		await search.fill("?studio");
		await expect(search).toHaveValue("?studio");
		await search.press("Tab");
		await expect(page.getByLabel("Ask", { exact: true })).toHaveCount(0);
		await page.keyboard.press("Escape");
		await page.goto("/#/ask");
		await expect(page.locator('[data-node="m:studio"]')).toBeVisible();
		await expect(
			page
				.getByRole("navigation", { name: "Main" })
				.getByRole("button", { name: "Home" }),
		).toHaveAttribute("aria-current", "page");
	});

	test("pasting text that comes with a file keeps the text", async ({
		page,
	}) => {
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
		await expect(page.locator(".selector-line")).toHaveText(
			"machine=studio project=apparish",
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
			{
				timeout: 8000,
			},
		);
	});

	test("broadcast builder: sentence, facets, selector, keyboard, everyone", async ({
		page,
		request,
	}) => {
		const other = (
			await apiGet<{ values: { value: string }[] }>(
				request,
				"/api/v1/facets?selector=project%3Dapparish&facet=machine&top=1",
			)
		).values[0]!.value;
		await ready(page);
		await page.locator(".broadcast-btn").click();
		const count = page.getByTestId("match-count");
		const sentence = page.locator(".bc-sentence");
		await expect(count).toHaveText(/^3,\d{3} agents on 200 machines$/);
		await expect(sentence).toHaveText(/^Send to everyone/);
		await expect(page.locator(".bc-card:not(.is-more)")).toHaveCount(8);
		await expect(page.locator(".bc-card.is-more")).toContainText(
			"192 more machines",
		);

		await page.getByRole("button", { name: "Edit selector" }).click();
		await expect(page.getByLabel("Selector")).toHaveValue("*");
		await page.getByRole("button", { name: "Done" }).click();

		await page.getByRole("button", { name: "Narrow it down" }).click();
		await page
			.locator('.fchip[data-facet="project"][data-value="apparish"]')
			.click();
		await expect(sentence).toContainText("all agents in apparish");
		await page.getByLabel("Search machine").fill("stud");
		await page
			.locator('.fchip[data-facet="machine"][data-value="studio"]')
			.click();
		await expect(count).toHaveText("8 agents on 1 machine");
		await page.getByLabel("Search machine").fill("");
		await page.keyboard.press("Escape");
		await expect(page.locator("#bc-who")).toHaveCount(0);
		await expect(count).toBeVisible();

		await page.getByRole("button", { name: "Edit selector" }).click();
		const sel = page.getByLabel("Selector");
		await sel.fill(`project=apparish machine=studio|${other}`);
		await expect(sentence).toContainText(`on studio or ${other}`);
		await expect(page.getByTestId("validity")).toHaveText(/Valid, \d+/);
		await sel.blur();
		await page.getByRole("button", { name: "Remove machine" }).click();
		await expect(sentence).not.toContainText("on studio");

		// Everyone confirms in one click with breakdown (no type-the-count).
		const msg = page.getByLabel("Broadcast message");
		await sel.fill("*");
		await msg.fill("hi everyone");
		await page.getByRole("button", { name: /^Send to 3,\d{3}/ }).click();
		const allConfirm = page.getByRole("alertdialog", {
			name: "Confirm broadcast",
		});
		await expect(allConfirm).toContainText(/Send to 3,\d{3} agents/);
		await expect(allConfirm.locator(".breakdown")).toBeVisible();
		await expect(allConfirm.getByRole("textbox")).toHaveCount(0);
		await allConfirm.getByRole("button", { name: "Cancel" }).click();

		// Empty message error + keyboard no-match + reduced motion send.
		await sel.fill(`project=apparish machine=studio|${other}`);
		await msg.fill("");
		await page.getByRole("button", { name: /^Send to \d+/ }).click();
		await expect(page.locator(".bc-error")).toHaveText(
			"Write a message first.",
		);
		await expect(msg).toBeFocused();

		await page.emulateMedia({ reducedMotion: "reduce" });
		await sel.fill("project=does-not-exist");
		await expect(count).toHaveText("0 agents on 0 machines");
		await expect(
			page.getByRole("button", { name: "Send to 0" }),
		).toBeDisabled();
		await sel.fill(`project=apparish machine=studio|${other}`);
		await msg.fill("ping");
		await page.keyboard.press("ControlOrMeta+Enter");
		const confirm = page.getByRole("alertdialog", {
			name: "Confirm broadcast",
		});
		await expect(confirm.locator(".breakdown")).toContainText("studio");
		await confirm.getByRole("button", { name: /^Send to/ }).click();
		await expect(
			page.getByRole("dialog", { name: "Broadcast results" }),
		).toBeVisible();
		await expect(
			page.locator('.bc-results .bc-face:not([data-state="queued"])').first(),
		).toBeVisible({
			timeout: 8000,
		});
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
		await expect(t).toContainText("peer says hi");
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
		await expect(spec).toHaveAttribute("target", "_blank");
		await expect(spec).toHaveAttribute("rel", "noopener noreferrer");
		expect(
			await t
				.locator(
					'a[href*="/Users/"], a[href*="notes.md"], a[href^="file:"], a[href="#usage"]',
				)
				.count(),
		).toBe(0);

		const ref = t.getByRole("button", { name: "compare page" });
		await expect(ref).toHaveAttribute(
			"title",
			"Copy /Users/me/demo/.qa/compare.html",
		);
		await expect(t.getByRole("button", { name: "a file url" })).toHaveAttribute(
			"title",
			"Copy /tmp/a b.txt",
		);
		await expect(t.getByText("a section", { exact: true })).toBeVisible();
		const before = page.url();
		await ref.click();
		await expectToast(page, "Path copied");
		expect((await copies(page)).at(-1)).toBe("/Users/me/demo/.qa/compare.html");
		expect(page.url()).toBe(before);

		expect(
			await page
				.locator('a[href^="javascript"], a[href^="data:"], a[href^="vbscript"]')
				.count(),
		).toBe(0);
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
		await expect(t).toContainText("[Image blocked: px]");
		await expect(
			t.getByRole("img", { name: "Image unavailable" }).first(),
		).toBeVisible();
		await expect(
			t.locator('[data-streamdown="strong"]', { hasText: "bold" }).first(),
		).toBeVisible();
		expect(
			await page.evaluate(() => (window as { __xss?: number }).__xss),
		).toBeUndefined();
		expect(errors.filter((e) => !/415/.test(e))).toEqual([]);
		errors.length = 0;
	});

	test("approval card shows exact arguments and decides with a passkey", async ({
		page,
		request,
		context,
	}) => {
		await resetPasskeys(request);
		await page.goto(`${localhostBase()}/`);
		const { cdp, authenticatorId } = await addAuthenticator(page, context);
		const id = await agentId(request, "name=apparish-auth");
		await page.goto(`${localhostBase()}/#/approval/${encodeURIComponent(id)}`);
		const card = page.locator(".approval-card");
		await expect(card).toContainText("apparish-auth on studio wants to run");
		await expect(
			card.locator(".mk-ctl", { hasText: "<U+202E>" }),
		).toBeVisible();
		await expect(
			card.locator(".mk-ctl", { hasText: "<U+200B>" }),
		).toBeVisible();
		await expect(card.locator(".ds-ap-lead")).toContainText(
			"Clean and rebuild",
		);
		await expect(
			card.locator(".ds-ap-code .mk-ctl", { hasText: "<U+202E>" }),
		).toBeVisible();
		await expect(card.locator(".ds-ap-code")).toContainText("bun build");
		await expect(card.locator(".ds-ap-meta")).toContainText("apparish");
		await expect(
			card.locator('[title^="Input sha256:9f2c41d07ab3e85c"]'),
		).toHaveCount(1);
		await expect(card.locator(".countdown")).toHaveText(/Expires \d+:\d\d/);
		await expect(card.locator(".session-rules")).toHaveText(
			"For session: Bash(bun·build·*)",
		);

		await card
			.getByRole("button", { name: /^Allow once( · Face ID)?$/ })
			.click();
		const prove = page.getByRole("dialog", { name: "Prove Human" });
		await expect(prove).toContainText("To answer this prompt");
		await expect(prove).not.toContainText("pulsar passkeys add");
		await prove.getByRole("button", { name: "Prove with passkey" }).click();
		await expect(prove).toHaveCount(0);
		await expect(page.locator(".toast")).toContainText("New passkey");
		await expect(page.locator(".prompt-outcome")).toContainText(
			/Allowed once by You · passkey session on Mac \(studio\) · \d/,
		);
		const { credentials } = await cdp.send("WebAuthn.getCredentials", {
			authenticatorId,
		});
		expect(credentials.length).toBe(1);
		expect(credentials[0]!.rpId).toBe("localhost");

		await page.getByRole("button", { name: "Settings", exact: true }).click();
		let settings = page.getByRole("dialog", { name: "Settings" });
		await expect(settings.locator("#set-keys ~ ul li")).toHaveCount(1);
		await expect(settings.locator("#set-sessions ~ ul li")).toContainText(
			"on studio",
		);

		await page.reload();
		await page.getByRole("button", { name: "Settings", exact: true }).click();
		settings = page.getByRole("dialog", { name: "Settings" });
		await settings.getByRole("button", { name: /^Remove passkey/ }).click();
		await settings
			.getByRole("button", { name: /^Confirm: remove passkey/ })
			.click();
		await expect(prove).toContainText("To remove a device");
		await proveInSheet(page);
		await expect(page.locator(".toast")).toContainText("removed");
		await expect(settings).toContainText("No device has proven you're human");
		await restoreMock(request);
	});

	test("keyboard: help, palette, j/k, row menu Escape, and modal shortcut guard", async ({
		page,
	}) => {
		await ready(page);
		await page.keyboard.press("?");
		await expect(
			page.getByRole("dialog", { name: "Keyboard shortcuts" }),
		).toBeVisible();
		await page.keyboard.press("Escape");
		await page.keyboard.press("ControlOrMeta+k");
		const palette = page.getByRole("dialog", { name: "Search the pool" });
		await palette.getByLabel("Search").fill("mbp");
		await expect(page.locator(".palette-list .row").first()).toBeVisible();
		await palette
			.getByLabel("Search")
			.dispatchEvent("keydown", { key: "Enter", isComposing: true });
		await expect(palette).toBeVisible();
		await page.keyboard.press("Escape");

		await page.keyboard.press("j");
		await expect(page.locator(".tree .focused")).toHaveCount(1);
		const settingsBtn = page.getByRole("button", {
			name: "Settings",
			exact: true,
		});
		await settingsBtn.focus();
		await page.keyboard.press("Enter");
		const settings = page.getByRole("dialog", { name: "Settings" });
		await expect(settings).toBeVisible();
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

		await page.keyboard.press("j");
		await page.keyboard.press("Enter");
		await expect(
			page.locator(".session-header h1, .scope h1").first(),
		).toBeVisible();
	});

	test("keys pressed before the shortcuts load are not lost", async ({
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
		await expect(page).not.toHaveURL(/#\/broadcast/);
		release();
		await expect(page.locator(".tree .focused")).toHaveCount(1);
		await expect(page).toHaveURL(/#\/broadcast/);
		await expect(page.getByTestId("match-count")).toHaveText(/^3,\d{3} agents/);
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
		await expect(page.locator(".session-header h1")).toHaveText(
			"apparish-auth",
		);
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

	test("the session header links the repo, branch and PR out; plain text without a remote", async ({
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
			await expect(a).toHaveAttribute("target", "_blank");
			await expect(a).toHaveAttribute("rel", "noopener noreferrer");
		}
		const pr = meta.getByRole("link", { name: "PR #1402" });
		await expect(pr).toHaveCSS("text-decoration-line", "none");
		await pr.hover();
		await expect(pr).toHaveCSS("text-decoration-line", "underline");
		const prose = page.locator(".transcript .ds-prose", { hasText: "#1402" });
		await expect(
			prose.first().getByRole("link", { name: "#1402" }).first(),
		).toHaveAttribute("href", `${repo}/pull/1402`);
		await expect(
			prose.first().locator("code", { hasText: "#1402" }).locator("a"),
		).toHaveCount(0);

		await openAgent(page, request, "project=ember");
		await expect(meta).toContainText("ember");
		await expect(meta.getByRole("link")).toHaveCount(0);
	});

	test("QR code and single machines-to-projects tree", async ({ page }) => {
		await ready(page);
		await expect(
			page.getByRole("radiogroup", { name: "Group by" }),
		).toHaveCount(0);
		await expect(
			page.locator(".d-section", { hasText: /^Machines$/ }),
		).toBeVisible();
		await page.locator("#filter").fill("apparish");
		await expect(
			page.locator('[data-node="m:studio/p:apparish"]'),
		).toBeVisible();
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

test.describe("desktop extras", () => {
	test("pushed messages: the operator's own turn, the app's, an agent's, no frame text", async ({
		page,
		request,
	}) => {
		await openAgent(page, request, "name=omp@apparish machine=studio");
		const t = page.locator(".transcript");
		const op = t.locator('[data-pulsar-id="m_op1"]');
		await expect(op).toHaveClass(/ds-turn--user/);
		await expect(op.locator(".ds-author-name")).toHaveText("Ada Lovelace");
		await expect(op.locator(".ds-author-via")).toHaveText(
			"via Pulsar on studio",
		);
		await expect(op.locator(".ds-author-via")).toHaveAttribute(
			"title",
			"Pulsar message m_op1",
		);
		await expect(op.locator(".ds-bubble")).toHaveText(
			"tighten the refresh lock and add a test",
		);
		const app = t.locator('[data-pulsar-id="m_app1"]');
		await expect(app).toHaveClass(/ds-turn--peer/);
		await expect(app.locator(".ds-author-name")).toHaveText(
			"From the Pulsar app (not verified)",
		);
		await expect(app).toContainText("is the deploy done?");
		const agent = t.locator('[data-pulsar-id="m_ag1"]');
		await expect(agent.locator(".ds-author-name")).toHaveText("codex@apparish");
		await expect(agent.locator(".ds-author-via")).toHaveText("Another agent");
		for (const frame of [
			"[human operator",
			"[pulsar]",
			"respond m_",
			"— via Pulsar",
		])
			await expect(t).not.toContainText(frame);
	});

	test("load earlier keeps at most 300 events and streaming resumes", async ({
		page,
		request,
	}) => {
		await openAgent(page, request, "name=omp@apparish");
		const events = page.locator(".transcript .ev");
		await expect(events.filter({ visible: true }).first()).toBeVisible();
		const earlier = page.locator(".load-earlier");
		for (let i = 0; i < 4 && (await earlier.isVisible()); i++) {
			await earlier.click();
			await page.waitForTimeout(300);
			expect(await events.count()).toBeLessThanOrEqual(300);
		}
		await expect(earlier).toBeHidden({ timeout: 10_000 });
		const latest = page.locator(".new-pill");
		if (await latest.isVisible()) await latest.click();
		const before = await page.locator(".transcript").textContent();
		await expect
			.poll(
				async () =>
					(await page.locator(".transcript").textContent()) !== before,
				{
					timeout: 10_000,
				},
			)
			.toBe(true);
		expect(await events.count()).toBeLessThanOrEqual(300);
	});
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

test.describe("Prove Human", () => {
	test.use({ proveSends: true });
	test("an unproven send opens Prove Human; Send without proving still sends, once per tab", async ({
		page,
		request,
	}) => {
		await resetPasskeys(request);
		await expandAuth(page, "codex@apparish");
		await page.locator(".composer-input").fill("rebase on main");
		await page.keyboard.press("ControlOrMeta+Enter");
		const sheet = page.getByRole("dialog", { name: "Prove Human" });
		await expect(sheet).toContainText("human operator");
		await expectCleanCopy(page, "Prove Human (send)", ".prove-sheet");
		await sheet.getByRole("button", { name: "Send without proving" }).click();
		await expect(sheet).toHaveCount(0);
		await expect(page.locator(".ds-delivery").last()).toBeVisible({
			timeout: 8000,
		});
		await page.locator(".composer-input").fill("and run the tests");
		await page.keyboard.press("ControlOrMeta+Enter");
		await expect(
			page
				.locator(".ds-turn--user, .ds-turn--peer.is-app", {
					hasText: "and run the tests",
				})
				.last(),
		).toBeVisible();
		await expect(sheet).toHaveCount(0);
	});
});

test.describe("Prove Human: approval alerts", () => {
	test("turning on approval alerts unproven opens Prove Human, then turns them on", async ({
		page,
		request,
		context,
	}) => {
		await page.addInitScript(() => {
			let sub: unknown = null;
			const fake = {
				endpoint: "https://fcm.googleapis.com/fcm/send/test",
				toJSON: () => ({
					endpoint: "https://fcm.googleapis.com/fcm/send/test",
					keys: { p256dh: "A".repeat(87), auth: "B".repeat(22) },
				}),
				unsubscribe: async () => {
					sub = null;
					return true;
				},
			};
			const reg = {
				pushManager: {
					getSubscription: async () => sub,
					subscribe: async () => {
						sub = fake;
						return fake;
					},
				},
			};
			Object.assign(window, { PushManager: () => {} });
			Object.defineProperty(window, "Notification", {
				value: {
					permission: "default",
					requestPermission: async () => "granted",
				},
			});
			navigator.serviceWorker.getRegistration = (async () =>
				reg) as unknown as typeof navigator.serviceWorker.getRegistration;
		});
		await resetPasskeys(request);
		await page.goto(`${localhostBase()}/`);
		await addAuthenticator(page, context);
		await page.getByRole("button", { name: "Settings", exact: true }).click();
		const settings = page.getByRole("dialog", { name: "Settings" });
		const alerts = settings.getByRole("switch", { name: "Approval alerts" });
		await expect(alerts).not.toBeChecked();
		await alerts.click();
		await expect(
			page.getByRole("dialog", { name: "Prove Human" }),
		).toContainText("To turn on approval alerts");
		await proveInSheet(page);
		await expect(alerts).toBeChecked();
	});
});
