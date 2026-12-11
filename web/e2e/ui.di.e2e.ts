import type { Locator, Page } from "@playwright/test";
import { agentId, expect, ready, test } from "./fixtures.ts";
import { isPhone, setupPasskey } from "./helpers.ts";
import * as A from "./ui-audit.ts";

type Screen = [
	name: string,
	open: (page: Page, id: string) => Promise<void>,
	sheetTitle?: string,
];

const openSess = async (page: Page, id: string) => {
	await page.goto(`/#/a/${encodeURIComponent(id)}`);
	await page.locator(".transcript .ev:visible").first().waitFor();
};

const phoneHome = async (page: Page) => {
	await page.goto("/");
	await page.locator('[data-node="m:studio"]').waitFor();
};

const DESKTOP_SCREENS: Screen[] = [
	["home", async (p) => ready(p)],
	["session", openSess],
	[
		"needs you",
		async (p) => {
			await p.goto("/#/needs");
			await p.locator(".d-main").first().waitFor();
		},
	],
	[
		"palette",
		async (p) => {
			await ready(p);
			await p.keyboard.press("ControlOrMeta+k");
			await p.getByRole("dialog").first().waitFor();
		},
	],
	[
		"settings",
		async (p) => {
			await ready(p);
			await p.getByRole("button", { name: "Settings" }).first().click();
			await p.getByRole("radiogroup", { name: "Appearance" }).waitFor();
		},
	],
	[
		"broadcast",
		async (p) => {
			await ready(p);
			await p.keyboard.press("ControlOrMeta+Shift+b");
			await p.getByTestId("match-count").waitFor();
		},
	],
	[
		"shortcuts",
		async (p) => {
			await ready(p);
			await p.keyboard.press("?");
			await p.getByRole("dialog", { name: "Keyboard shortcuts" }).waitFor();
		},
	],
	[
		"prove human",
		async (p) => {
			await ready(p);
			await p.getByRole("button", { name: /^Prove Human/ }).click();
			await p.getByRole("dialog", { name: "Prove Human" }).waitFor();
		},
	],
	[
		"context menu",
		async (p) => {
			await ready(p);
			await p.locator('[data-node="m:studio"]').click({ button: "right" });
			await p.getByRole("menu").first().waitFor();
		},
	],
];

const PHONE_SCREENS: Screen[] = [
	["home", phoneHome],
	["agent", openSess],
	[
		"needs you",
		async (p) => {
			await p.goto("/#/needs");
			await p.locator(".p-attn").first().waitFor();
		},
	],
	[
		"settings",
		async (p) => {
			await p.goto("/#/settings");
			await p.getByRole("radiogroup", { name: "Appearance" }).waitFor();
		},
	],
	[
		"broadcast",
		async (p) => {
			await phoneHome(p);
			await p.getByRole("button", { name: "Broadcast…" }).tap();
			await p.getByTestId("match-count").waitFor();
		},
		"Broadcast",
	],
];

async function insets(page: Page, sat: number, sab: number) {
	await page.addInitScript(
		([t, b]) => {
			const apply = () => {
				const r = document.documentElement?.style;
				if (!r) return;
				r.setProperty("font-size", "17px");
				r.setProperty("--sat", `${t}px`);
				r.setProperty("--sab", `${b}px`);
			};
			apply();
			document.addEventListener("DOMContentLoaded", apply);
			try {
				localStorage.setItem("pulsar.installHint", "1");
			} catch {}
		},
		[sat, sab] as const,
	);
}

const nearGap = (
	fn: (l: Locator) => Promise<number>,
	a: Locator,
	b: Locator,
	max: number,
	offset = 0,
	msg?: string,
) =>
	expect
		.poll(async () => Math.abs((await fn(a)) - ((await fn(b)) + offset)), {
			message: msg,
		})
		.toBeLessThanOrEqual(max);

test.describe("UI invariants", () => {
	test("every clickable element shows the pointer cursor", async ({
		page,
		request,
	}) => {
		const phone = isPhone();
		const id = await agentId(
			request,
			phone ? "name=codex@apparish" : "name=apparish-auth",
		);
		for (const [name, open] of phone ? PHONE_SCREENS : DESKTOP_SCREENS) {
			await open(page, id);
			await page.waitForTimeout(phone ? 500 : 300);
			await A.expectPointerCursors(page, name);
		}
	});

	for (const scheme of ["light", "dark"] as const)
		test(`AA contrast and a screenshot per screen, ${scheme}`, async ({
			page,
			request,
			errors,
		}, info) => {
			const phone = isPhone();
			await page.emulateMedia({ colorScheme: scheme });
			if (phone) await insets(page, 50, 34);
			const id = await agentId(
				request,
				phone ? "name=codex@apparish" : "name=apparish-auth",
			);
			const approver = phone
				? await agentId(request, "name=apparish-auth")
				: "";
			const screens: Screen[] = phone
				? [
						...PHONE_SCREENS,
						[
							"prove human",
							async (p) => {
								await phoneHome(p);
								await p.getByTestId("tab-settings").tap();
								await p.getByRole("button", { name: /^Prove Human/ }).tap();
								await p.getByRole("dialog", { name: "Prove Human" }).waitFor();
							},
							"Prove Human",
						],
						[
							"approval",
							async (p) => {
								await phoneHome(p);
								await p.goto(`/#/approval/${encodeURIComponent(approver)}`);
								await p.locator(".prompt-inline .approval-card").waitFor();
							},
						],
					]
				: DESKTOP_SCREENS;

			for (const [name, open, sheetTitle] of screens) {
				await open(page, id);
				let box: {
					x: number;
					y: number;
					width: number;
					height: number;
				} | null = null;
				if (phone) {
					const title = sheetTitle
						? page.getByRole("heading", { name: sheetTitle, exact: true })
						: null;
					if (title) await expect(title).toBeInViewport();
					await A.animationsDone(page);
					box = (await title?.boundingBox()) ?? null;
					if (title && !box)
						throw Error(`The ${name} title disappeared before measurement`);
				} else await page.waitForTimeout(400);
				const session =
					!phone && name === "session"
						? await page.locator(".d-main .session").boundingBox()
						: null;
				const lum = await A.pageLuminance(
					page,
					box
						? { x: box.x + box.width / 2, y: box.y + box.height / 2 }
						: phone && (name === "approval" || name === "agent")
							? { x: 4, y: 406 }
							: session
								? {
										x: session.x + session.width - 10,
										y: session.y + session.height / 2,
									}
								: undefined,
				);
				if (scheme === "dark") expect(lum, name).toBeLessThan(0.05);
				else expect(lum, name).toBeGreaterThan(0.8);
				expect(
					await A.contrastFailures(page, "body *"),
					`${name} contrast`,
				).toEqual([]);
				expect(await A.flatButtons(page), `${name} button fills`).toEqual([]);
				const before = errors.length;
				const body = await page.screenshot({ caret: "initial" });
				if (phone) {
					const during = errors.splice(before);
					errors.push(
						...during.filter((e) => !/^Refused to apply a stylesheet/.test(e)),
					);
				}
				await info.attach(`${name}-${scheme}`, {
					body,
					contentType: "image/png",
				});
			}
		});
});

test.describe("desktop UI", () => {
	test("controls fit at tight desktop width and disabled send shows not-allowed", async ({
		page,
		request,
	}) => {
		test.skip(isPhone(), "desktop only");
		await page.setViewportSize({ width: 1024, height: 700 });
		await openSess(page, await agentId(request, "name=apparish-auth"));
		const send = page.getByRole("button", { name: /^(?:Send|Queue message)$/ });
		await expect(send).toBeDisabled();
		expect(await send.evaluate((e) => getComputedStyle(e).cursor)).toBe(
			"not-allowed",
		);
		await A.expectBarInside(
			page.getByRole("radiogroup", { name: "Priority" }),
			"composer priority",
		);
		await A.expectBarInside(page.locator(".d-main .composer"), "composer");
		await page.keyboard.press("ControlOrMeta+k");
		await A.expectBarInside(page.locator(".d-pal-input"), "palette search");
		await A.expectBarInside(page.locator(".d-pal-foot"), "palette footer");
		await page.keyboard.press("Escape");
		await page.getByRole("button", { name: "Settings" }).first().click();
		await A.expectBarInside(
			page.getByRole("navigation", { name: "Settings sections" }),
			"settings sections",
		);
		await A.expectBarInside(
			page.getByRole("radiogroup", { name: "Appearance" }),
			"appearance",
		);
		await page.setViewportSize({ width: 1100, height: 800 });
		for (const name of ["apparish-auth", "codex@billing", "codex@apparish"]) {
			await page.goto(
				`/#/a/${encodeURIComponent(await agentId(request, `name=${name}`))}`,
			);
			const head = page.locator(".d-session-head");
			await expect(head.locator("h1")).toHaveText(name);
			await expect(head.locator(".d-sh-actions .d-btn").first()).toBeVisible();
			const m = await head.evaluate((h) => ({
				past:
					Math.max(
						...[...h.querySelector(".d-sh-actions")!.querySelectorAll("*")]
							.filter((e) => e.getBoundingClientRect().width > 0)
							.map((e) => e.getBoundingClientRect().right),
					) - h.getBoundingClientRect().right,
				name: h.querySelector("h1")!.getBoundingClientRect().width,
			}));
			expect(m.past, `${name}: actions past header`).toBeLessThanOrEqual(0);
			expect(m.name, `${name}: name width`).toBeGreaterThanOrEqual(80);
		}
	});

	test("settings: every card's rows share one inset; a clicked section stays current", async ({
		page,
		request,
		context,
	}) => {
		test.skip(isPhone(), "desktop only");
		await setupPasskey(page, request, context);
		await page.reload();
		await page.getByRole("button", { name: "Settings" }).first().click();
		await expect(
			page.locator('section[aria-labelledby="set-keys"] .d-set-row').first(),
		).toBeVisible();
		const insetsList = await page
			.locator(".d-settings .d-set-card > .d-set-row")
			.evaluateAll((rows) =>
				rows.map((r) =>
					Math.round(
						r.firstElementChild!.getBoundingClientRect().left -
							r.parentElement!.getBoundingClientRect().left,
					),
				),
			);
		expect(insetsList.length).toBeGreaterThan(4);
		expect(new Set(insetsList)).toEqual(new Set([insetsList[0]]));
		const nav = page.getByRole("navigation", { name: "Settings sections" });
		await nav.getByRole("button", { name: "Machines" }).click();
		await page.mouse.move(0, 0);
		await expect(nav.locator('[aria-current="true"]')).toHaveText("Machines");
		const box = page.locator(".d-set-scroll");
		await expect
			.poll(() =>
				box.evaluate((el) => {
					const h = document.getElementById("set-machines")!;
					return (
						h.getBoundingClientRect().top - el.getBoundingClientRect().top <
							80 || el.scrollHeight - el.clientHeight - el.scrollTop <= 2
					);
				}),
			)
			.toBe(true);
		await expect(nav.locator('[aria-current="true"]')).toHaveText("Machines");
	});

	test("agent rows, needs badges, cards and the header pill line up", async ({
		page,
		request,
	}) => {
		test.skip(isPhone(), "desktop only");
		await ready(page);
		const project = page.locator('[data-node="m:studio/p:apparish"]');
		await expect(project.locator(".ds-needs-badge")).toBeVisible();
		await expect(
			page.locator('[data-node="m:studio"] .ds-needs-badge'),
		).toHaveCount(0);
		await project.locator(".chev").click();
		const row = page.locator(".d-row.agent:has(.ds-status--plain)").first();
		await row.waitFor();
		await expect
			.poll(
				async () =>
					(await row.locator(".ds-avatar").boundingBox())?.height ?? 0,
			)
			.toBeGreaterThanOrEqual(30);
		await nearGap(A.midY, row.locator(".ds-avatar"), row, 1);
		await nearGap(
			A.baselineY,
			row.locator(".d-name"),
			row.locator(".ds-status-text"),
			1,
		);
		const attn = page.locator(".d-row.attn").first();
		await nearGap(A.midY, attn.locator(".ds-avatar"), attn, 1);
		await nearGap(
			A.baselineY,
			attn.locator(".d-name"),
			attn.locator(".d-trail"),
			1,
		);
		await expect(project.locator(".ds-needs-badge")).toHaveCount(0);
		await project.locator(".chev").click();
		for (const [badge, label] of [
			[".d-section .ds-needs-badge", ".d-section > span:first-child"],
			[
				'[data-node="m:studio/p:apparish"] .ds-needs-badge',
				'[data-node="m:studio/p:apparish"] .d-name',
			],
		] as const) {
			const b = page.locator(badge).first();
			const box = (await b.boundingBox())!;
			expect(box.height, badge).toBeLessThanOrEqual(18);
			expect(box.height, badge).toBeGreaterThanOrEqual(14);
			expect(
				Number(await b.evaluate((el) => getComputedStyle(el).fontWeight)),
			).toBeGreaterThanOrEqual(600);
			await nearGap(A.midY, b, page.locator(label).first(), 1.5, 0, badge);
		}
		const card = page.locator(".d-card-row:not(.attn)").first();
		const pad = await card.evaluate(
			(el) =>
				parseFloat(getComputedStyle(el).paddingTop) -
				parseFloat(getComputedStyle(el).paddingBottom),
		);
		await nearGap(A.midY, card.locator(".ds-avatar"), card, 1, pad / 2);
		await nearGap(
			A.baselineY,
			card.locator(".d-card-title"),
			card.locator(".d-card-meta"),
			1,
		);
		await page.goto(
			`/#/a/${encodeURIComponent(await agentId(request, "name=apparish-auth"))}`,
		);
		const head = page.locator(".d-sh-line1");
		await head.locator(".ds-status").waitFor();
		await nearGap(
			A.baselineY,
			head.locator("h1"),
			head.locator(".ds-status-text"),
			1,
		);
	});

	test("one chip per shortcut, aligned with its label", async ({ page }) => {
		test.skip(isPhone(), "desktop only");
		await ready(page);
		const broadcast = page.locator(".d-nav-item", { hasText: "Broadcast" });
		const chip = broadcast.locator(".ds-kbd");
		await expect(chip).toHaveCount(1);
		await expect(chip.locator(".ds-key")).toHaveCount(3);
		const mac = await page.evaluate(() =>
			/Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent),
		);
		await expect(chip).toHaveText(mac ? "⌘⇧B" : "Ctrl+Shift+B");
		await expect(chip).toHaveAttribute("aria-hidden", "true");
		await nearGap(A.midY, chip, broadcast.locator("svg").first(), 2);
		expect((await chip.boundingBox())!.height).toBe(20);
		await page.keyboard.press("?");
		const help = page.getByRole("dialog", { name: "Keyboard shortcuts" });
		await expect(help.locator(".ds-kbd").first()).not.toHaveAttribute(
			"aria-hidden",
			"true",
		);
		await expect(help.locator(".ds-kbd .sr-only").first()).toHaveText(
			mac ? "Command K" : "Control K",
		);
	});

	test("Appearance follows system, persists, and applies before first paint", async ({
		page,
	}) => {
		test.skip(isPhone(), "desktop only");
		await page.emulateMedia({ colorScheme: "light" });
		await ready(page);
		const html = page.locator("html");
		await expect(html).not.toHaveAttribute("data-theme", /.*/);
		expect(await A.pageLuminance(page)).toBeGreaterThan(0.8);
		await page.getByRole("button", { name: "Settings" }).first().click();
		const group = page.getByRole("radiogroup", { name: "Appearance" });
		await group.getByRole("radio", { name: "Dark" }).click();
		await expect(html).toHaveAttribute("data-theme", "dark");
		expect(await A.pageLuminance(page)).toBeLessThan(0.05);
		await expect(
			page.locator('meta[name="theme-color"]').first(),
		).toHaveAttribute("content", "#090b12");

		let release = () => {};
		const held = new Promise<void>((r) => {
			release = r;
		});
		await page.route("**/_app/*.js", async (route) => {
			await held;
			await route.continue();
		});
		await page.goto("/", { waitUntil: "commit" });
		await page.locator(".boot-shell").waitFor();
		await expect(html).toHaveAttribute("data-theme", "dark");
		expect(await A.pageLuminance(page)).toBeLessThan(0.05);
		release();
		await page.locator('[data-node="m:studio"]').waitFor();
		await page.getByRole("button", { name: "Settings" }).first().click();
		await group.getByRole("radio", { name: "System" }).click();
		await expect(html).not.toHaveAttribute("data-theme", /.*/);
		await page.emulateMedia({ colorScheme: "dark" });
		expect(await A.pageLuminance(page)).toBeLessThan(0.05);
		await group.getByRole("radio", { name: "Light" }).click();
		expect(await A.pageLuminance(page)).toBeGreaterThan(0.8);
	});

	test("resizable sidebar drags, supports keyboard, resets, and persists without shift", async ({
		page,
	}) => {
		test.skip(isPhone(), "desktop only");
		const side = () =>
			page
				.locator("aside.d-side")
				.first()
				.evaluate((e) => Math.round(e.getBoundingClientRect().width));
		const h = page.getByRole("separator", { name: "Resize sidebar" });
		await page.addInitScript(() => {
			const w = window as unknown as { __firstSide?: number };
			new MutationObserver((_, obs) => {
				const el = document.querySelector("aside.d-side");
				if (!el) return;
				w.__firstSide = Math.round(el.getBoundingClientRect().width);
				obs.disconnect();
			}).observe(document, { childList: true, subtree: true });
		});
		await ready(page);
		expect(await side()).toBe(296);
		expect(await h.evaluate((e) => getComputedStyle(e).cursor)).toBe(
			"col-resize",
		);
		const b = (await h.boundingBox())!;
		const sx = b.x + b.width / 2;
		await page.mouse.move(sx, 450);
		await page.mouse.down();
		await page.mouse.move(sx + 50, 450, { steps: 4 });
		expect(
			await page.evaluate(() => getComputedStyle(document.body).userSelect),
		).toBe("none");
		await page.mouse.move(sx + 100, 450, { steps: 4 });
		await page.mouse.up();
		expect(await side()).toBe(396);
		expect(
			await page.evaluate(() => getComputedStyle(document.body).userSelect),
		).not.toBe("none");
		await h.focus();
		await page.keyboard.press("End");
		expect(await side()).toBe(480);
		await page.keyboard.press("Home");
		expect(await side()).toBe(220);
		await h.dblclick();
		expect(await side()).toBe(296);
		for (let i = 0; i < 4; i++) await page.keyboard.press("ArrowRight");
		expect(await side()).toBe(360);
		await A.settled(page);
		await page.reload();
		await page.locator('[data-node="m:studio"]').waitFor();
		expect(await side()).toBe(360);
		expect(
			await page.evaluate(
				() => (window as unknown as { __firstSide?: number }).__firstSide,
			),
		).toBe(360);
		await page.setViewportSize({ width: 1024, height: 800 });
		await h.focus();
		await page.keyboard.press("End");
		expect(await side()).toBe(410);
		await page.setViewportSize({ width: 1440, height: 900 });
		await expect.poll(side).toBe(410);
	});
});

test.describe("phone UI", () => {
	for (const [w, h, sat, sab, mode] of [
		[375, 812, 50, 34, "installed"],
		[375, 629, 0, 0, "Safari tab"],
	] as const)
		test(`bars fit at ${w}×${h} (${mode})`, async ({ page, request }) => {
			test.skip(!isPhone(), "phone only");
			await page.setViewportSize({ width: w, height: h });
			await insets(page, sat, sab);
			const ins = { top: sat, bottom: sab };
			const id = await agentId(request, "name=codex@apparish");
			await phoneHome(page);
			await expect(page.locator("ion-segment")).toHaveCount(0);
			await openSess(page, id);
			const dock = page.locator(".m-composer");
			await A.expectBarInside(dock, "agent composer", ins);
			const [d, field, send] = await Promise.all([
				dock.boundingBox(),
				dock.locator("textarea").boundingBox(),
				dock
					.getByRole("button", { name: /^(?:Send|Queue message)$/ })
					.boundingBox(),
			]);
			expect(field!.x + field!.width).toBeLessThanOrEqual(d!.x + d!.width - 9);
			expect(send!.x + send!.width).toBeLessThanOrEqual(
				field!.x + field!.width - 2,
			);
			await phoneHome(page);
			await page.getByRole("button", { name: "Broadcast…" }).tap();
			await page.getByTestId("match-count").waitFor();
			await page.waitForTimeout(600);
			const compose = page.locator(".bc-compose");
			await A.expectBarInside(compose, "broadcast dock", ins);
			await A.expectBarInside(
				compose.getByRole("radiogroup", { name: "Priority" }),
				"broadcast priority",
				ins,
			);
			const [c, sendAll] = await Promise.all([
				compose.boundingBox(),
				compose.getByRole("button", { name: /^Send to/ }).boundingBox(),
			]);
			expect(sendAll!.width).toBeGreaterThan(c!.width - 40);
		});

	test("agent rows, needs badges line up, and keyboard hints are hidden", async ({
		page,
	}) => {
		test.skip(!isPhone(), "phone only");
		await page.goto("/#/needs");
		const needs = page.locator(".p-row.is-needs").first();
		await needs.waitFor();
		await nearGap(A.midY, needs.locator(".p-lead"), needs, 1);
		await nearGap(
			A.baselineY,
			needs.locator(".p-title"),
			needs.locator(".p-trail .p-quiet"),
			1,
		);
		await phoneHome(page);
		const machine = page.locator('[data-tree-node="m:studio"]');
		const project = page.locator('[data-tree-node="m:studio/p:apparish"]');
		await expect(project).toBeVisible();
		await machine.locator("ion-item").tap();
		await expect(machine.locator(".ds-needs-badge")).toBeVisible();
		await machine.locator("ion-item").tap();
		const group = project.locator(".p-row");
		const badge = group.locator(".ds-needs-badge");
		await expect(badge).toBeVisible();
		await nearGap(A.midY, badge, group.locator(".p-title"), 1.5);
		await page.locator('[data-tree-node="m:studio/p:apparish"] ion-item').tap();
		const row = page.locator(".p-row.is-agent:has(.ds-status--plain)").first();
		await row.waitFor();
		await nearGap(A.midY, row.locator(".ds-avatar"), row, 1);
		await nearGap(
			A.baselineY,
			row.locator(".p-title"),
			row.locator(".ds-status-text"),
			1,
		);
		expect(
			await page.evaluate(() => {
				const k = document.createElement("kbd");
				k.className = "ds-kbd";
				k.textContent = "⌘K";
				document.body.append(k);
				return getComputedStyle(k).display;
			}),
		).toBe("none");
	});

	test("Appearance: System, Light or Dark, saved on this device", async ({
		page,
	}) => {
		test.skip(!isPhone(), "phone only");
		await page.emulateMedia({ colorScheme: "light" });
		await page.goto("/#/settings");
		const group = page.getByRole("radiogroup", { name: "Appearance" });
		await group.getByRole("radio", { name: "Dark" }).tap();
		await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
		expect(await A.pageLuminance(page)).toBeLessThan(0.05);
		await A.settled(page);
		await page.reload();
		await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
		await group.getByRole("radio", { name: "System" }).tap();
		await expect(page.locator("html")).not.toHaveAttribute("data-theme", /.*/);
		expect(await A.pageLuminance(page)).toBeGreaterThan(0.8);
	});
});
