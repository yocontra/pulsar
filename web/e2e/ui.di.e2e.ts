import type { Page } from "@playwright/test";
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

async function phoneHome(page: Page) {
	await page.goto("/");
	await page.locator('[data-node="m:studio"]').waitFor();
}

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
		([sat, sab]) => {
			const apply = () => {
				const r = document.documentElement?.style;
				if (!r) return;
				r.setProperty("font-size", "17px");
				r.setProperty("--sat", `${sat}px`);
				r.setProperty("--sab", `${sab}px`);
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

const near = (gap: () => Promise<number>, max: number, msg?: string) =>
	expect.poll(gap, msg ? { message: msg } : undefined).toBeLessThanOrEqual(max);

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
	test("disabled controls show not-allowed", async ({ page, request }) => {
		test.skip(isPhone(), "desktop only");
		await openSess(page, await agentId(request, "name=apparish-auth"));
		const send = page.getByRole("button", { name: /^(?:Send|Queue message)$/ });
		await expect(send).toBeDisabled();
		expect(await send.evaluate((e) => getComputedStyle(e).cursor)).toBe(
			"not-allowed",
		);
	});

	for (const [w, h] of [
		[1440, 900],
		[1280, 800],
		[1024, 700],
	] as const)
		test(`tab bars and the composer fit at ${w}×${h}`, async ({
			page,
			request,
		}) => {
			test.skip(isPhone(), "desktop only");
			await page.setViewportSize({ width: w, height: h });
			await openSess(page, await agentId(request, "name=apparish-auth"));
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

	for (const width of [1280, 1100])
		test(`session header fits at ${width} px: no action past its edge, the name visible`, async ({
			page,
			request,
		}) => {
			test.skip(isPhone(), "desktop only");
			await page.setViewportSize({ width, height: 800 });
			for (const name of ["apparish-auth", "codex@billing", "codex@apparish"]) {
				const id = await agentId(request, `name=${name}`);
				await page.goto(`/#/a/${encodeURIComponent(id)}`);
				const head = page.locator(".d-session-head");
				await expect(head.locator("h1")).toHaveText(name);
				await expect(
					head.locator(".d-sh-actions .d-btn").first(),
				).toBeVisible();
				const m = await head.evaluate((h) => {
					const right = Math.max(
						...[...h.querySelector(".d-sh-actions")!.querySelectorAll("*")]
							.filter((e) => e.getBoundingClientRect().width > 0)
							.map((e) => e.getBoundingClientRect().right),
					);
					return {
						past: right - h.getBoundingClientRect().right,
						name: h.querySelector("h1")!.getBoundingClientRect().width,
					};
				});
				expect(m.past, `${name}: actions past header`).toBeLessThanOrEqual(0);
				expect(m.name, `${name}: name width`).toBeGreaterThanOrEqual(80);
			}
		});

	test("agent rows, needs badges and the header pill line up", async ({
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
		const av = row.locator(".ds-avatar");
		await expect
			.poll(async () => (await av.boundingBox())?.height ?? 0)
			.toBeGreaterThanOrEqual(30);
		await near(
			async () => Math.abs((await A.midY(av)) - (await A.midY(row))),
			1,
		);
		await near(
			async () =>
				Math.abs(
					(await A.baselineY(row.locator(".d-name"))) -
						(await A.baselineY(row.locator(".ds-status-text"))),
				),
			1,
		);
		const attn = page.locator(".d-row.attn").first();
		await near(
			async () =>
				Math.abs(
					(await A.midY(attn.locator(".ds-avatar"))) - (await A.midY(attn)),
				),
			1,
		);
		await near(
			async () =>
				Math.abs(
					(await A.baselineY(attn.locator(".d-name"))) -
						(await A.baselineY(attn.locator(".d-trail"))),
				),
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
			await near(
				async () =>
					Math.abs(
						(await A.midY(b)) - (await A.midY(page.locator(label).first())),
					),
				1.5,
				badge,
			);
		}
		const card = page.locator(".d-card-row:not(.attn)").first();
		const pad = await card.evaluate(
			(el) =>
				parseFloat(getComputedStyle(el).paddingTop) -
				parseFloat(getComputedStyle(el).paddingBottom),
		);
		await near(
			async () =>
				Math.abs(
					(await A.midY(card.locator(".ds-avatar"))) -
						((await A.midY(card)) + pad / 2),
				),
			1,
		);
		await near(
			async () =>
				Math.abs(
					(await A.baselineY(card.locator(".d-card-title"))) -
						(await A.baselineY(card.locator(".d-card-meta"))),
				),
			1,
		);
		await page.goto(
			`/#/a/${encodeURIComponent(await agentId(request, "name=apparish-auth"))}`,
		);
		const head = page.locator(".d-sh-line1");
		await head.locator(".ds-status").waitFor();
		await near(
			async () =>
				Math.abs(
					(await A.baselineY(head.locator("h1"))) -
						(await A.baselineY(head.locator(".ds-status-text"))),
				),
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
		const [k, label] = await Promise.all([
			chip.boundingBox(),
			broadcast.locator("svg").first().boundingBox(),
		]);
		const mid = (b: { y: number; height: number }) => b.y + b.height / 2;
		expect(Math.abs(mid(k!) - mid(label!))).toBeLessThanOrEqual(2);
		expect(k!.height).toBe(20);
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

	test("Appearance follows the system, persists a choice, and applies before first paint", async ({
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
		await expect(group.getByRole("radio", { name: "System" })).toHaveAttribute(
			"aria-checked",
			"true",
		);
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

	test("the app still works when storage throws", async ({ page }) => {
		test.skip(isPhone(), "desktop only");
		await page.addInitScript(() => {
			Object.defineProperty(window, "localStorage", {
				get: () => {
					throw new DOMException("blocked", "SecurityError");
				},
			});
		});
		await ready(page);
		await page.getByRole("button", { name: "Settings" }).first().click();
		await page
			.getByRole("radiogroup", { name: "Appearance" })
			.getByRole("radio", { name: "Dark" })
			.click();
		await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
	});

	test.describe("resizable sidebar", () => {
		const side = (page: Page) =>
			page
				.locator("aside.d-side")
				.first()
				.evaluate((e) => Math.round(e.getBoundingClientRect().width));
		const handle = (page: Page) =>
			page.getByRole("separator", { name: "Resize sidebar" });

		test("drag within bounds, keys, reset, and the col-resize cursor", async ({
			page,
		}) => {
			test.skip(isPhone(), "desktop only");
			await ready(page);
			expect(await side(page)).toBe(296);
			const h = handle(page);
			expect(await h.evaluate((e) => getComputedStyle(e).cursor)).toBe(
				"col-resize",
			);
			const dragTo = async (dx: number) => {
				const b = (await h.boundingBox())!;
				const sx = b.x + b.width / 2;
				await page.mouse.move(sx, 450);
				await page.mouse.down();
				await page.mouse.move(sx + dx / 2, 450, { steps: 4 });
				expect(
					await page.evaluate(() => getComputedStyle(document.body).userSelect),
				).toBe("none");
				await page.mouse.move(sx + dx, 450, { steps: 4 });
				await page.mouse.up();
			};
			for (const [dx, w] of [
				[100, 396],
				[1000, 480],
				[-1000, 220],
			] as const) {
				await dragTo(dx);
				expect(await side(page)).toBe(w);
			}
			expect(
				await page.evaluate(() => getComputedStyle(document.body).userSelect),
			).not.toBe("none");
			await h.focus();
			for (const [key, w] of [
				["ArrowRight", 236],
				["End", 480],
				["ArrowLeft", 464],
				["Home", 220],
			] as const) {
				await page.keyboard.press(key);
				expect(await side(page)).toBe(w);
			}
			await h.dblclick();
			expect(await side(page)).toBe(296);
		});

		test("the width persists per device and applies with no layout shift", async ({
			page,
		}) => {
			test.skip(isPhone(), "desktop only");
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
			await handle(page).focus();
			for (let i = 0; i < 4; i++) await page.keyboard.press("ArrowRight");
			expect(await side(page)).toBe(360);
			await A.settled(page);
			await page.reload();
			await page.locator('[data-node="m:studio"]').waitFor();
			expect(await side(page)).toBe(360);
			expect(
				await page.evaluate(
					() => (window as unknown as { __firstSide?: number }).__firstSide,
				),
			).toBe(360);
			await page.setViewportSize({ width: 1024, height: 800 });
			await A.settled(page);
			await page.reload();
			await page.locator('[data-node="m:studio"]').waitFor();
			expect(await side(page)).toBe(360);
			await handle(page).focus();
			await page.keyboard.press("End");
			expect(await side(page)).toBe(410);
			await page.setViewportSize({ width: 1440, height: 900 });
			await expect.poll(() => side(page)).toBe(410);
		});
	});
});

test.describe("phone UI", () => {
	for (const [w, h, sat, sab, mode] of [
		[375, 812, 50, 34, "installed"],
		[390, 844, 47, 34, "installed"],
		[430, 932, 59, 34, "installed"],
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

	test("agent rows and needs badges line up", async ({ page }) => {
		test.skip(!isPhone(), "phone only");
		await page.goto("/#/needs");
		const needs = page.locator(".p-row.is-needs").first();
		await needs.waitFor();
		await near(
			async () =>
				Math.abs(
					(await A.midY(needs.locator(".p-lead"))) - (await A.midY(needs)),
				),
			1,
		);
		await near(
			async () =>
				Math.abs(
					(await A.baselineY(needs.locator(".p-title"))) -
						(await A.baselineY(needs.locator(".p-trail .p-quiet"))),
				),
			1,
		);
		await phoneHome(page);
		const machine = page.locator('[data-tree-node="m:studio"]');
		const project = page.locator('[data-tree-node="m:studio/p:apparish"]');
		await expect(project).toBeVisible();
		await expect(machine.locator(".ds-needs-badge")).toHaveCount(0);
		await machine.locator("ion-item").tap();
		await expect(machine.locator(".ds-needs-badge")).toBeVisible();
		await machine.locator("ion-item").tap();
		const group = project.locator(".p-row");
		const badge = group.locator(".ds-needs-badge");
		await expect(badge).toBeVisible();
		const ratio = async () =>
			((await badge.boundingBox())?.height ?? 0) /
			(await group
				.locator(".p-title")
				.evaluate((el) => parseFloat(getComputedStyle(el).fontSize)));
		await expect.poll(ratio).toBeLessThanOrEqual(1.2);
		await expect.poll(ratio).toBeGreaterThanOrEqual(1);
		expect(
			Number(await badge.evaluate((el) => getComputedStyle(el).fontWeight)),
		).toBeGreaterThanOrEqual(600);
		await near(
			async () =>
				Math.abs(
					(await A.midY(badge)) - (await A.midY(group.locator(".p-title"))),
				),
			1.5,
		);
		await page.locator('[data-tree-node="m:studio/p:apparish"] ion-item').tap();
		const row = page.locator(".p-row.is-agent:has(.ds-status--plain)").first();
		await row.waitFor();
		await near(
			async () =>
				Math.abs(
					(await A.midY(row.locator(".ds-avatar"))) - (await A.midY(row)),
				),
			1,
		);
		await near(
			async () =>
				Math.abs(
					(await A.baselineY(row.locator(".p-title"))) -
						(await A.baselineY(row.locator(".ds-status-text"))),
				),
			1,
		);
	});

	test("keyboard hints are hidden on touch", async ({ page }) => {
		test.skip(!isPhone(), "phone only");
		await phoneHome(page);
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

	test("a page chunk that fails to prefetch neither reloads nor errors", async ({
		page,
	}) => {
		test.skip(!isPhone(), "phone only");
		await page.route(/\/_app\/IdsPage\.[^/]+\.js$/, (r) => r.abort());
		let navigations = 0;
		page.on("framenavigated", (f) => {
			if (f === page.mainFrame()) navigations++;
		});
		await page.goto("/");
		await expect(page.locator("#app [data-node]").first()).toBeVisible();
		await page.waitForFunction(
			() =>
				performance
					.getEntriesByType("resource")
					.some((e) => e.name.includes("/_app/SettingsPage.")),
			undefined,
			{ timeout: 10_000 },
		);
		await page.evaluate(() => new Promise((r) => requestAnimationFrame(r)));
		expect(navigations).toBe(1);
		await expect(page.locator("#boot-error")).toBeHidden();
	});

	test("leaving while a page's chunk downloads goes where asked: no reload of the page left", async ({
		page,
		errors,
	}) => {
		test.skip(!isPhone(), "phone only");
		await page.route(/\/_app\/SettingsPage\.[^/]+\.js$/, () => {});
		const asked = page.waitForRequest(/\/_app\/SettingsPage\./);
		await page.goto("/#/settings");
		await asked;
		await expect(page.locator("html")).toHaveAttribute("data-booted", "");
		await page.goto("/");
		await expect(page).toHaveURL(/\/(#\/)?$/);
		await expect(page.locator('[data-node="m:studio"]')).toBeVisible();
		await expect(page.locator("#boot-error")).toBeHidden();
		errors.splice(
			0,
			errors.length,
			...errors.filter(
				(e) => !/module script failed|dynamically imported/i.test(e),
			),
		);
	});

	test("Appearance: System, Light or Dark, saved on this device", async ({
		page,
	}) => {
		test.skip(!isPhone(), "phone only");
		await page.emulateMedia({ colorScheme: "light" });
		await page.goto("/#/settings");
		const group = page.getByRole("radiogroup", { name: "Appearance" });
		await expect(group.getByRole("radio", { name: "System" })).toHaveAttribute(
			"aria-checked",
			"true",
		);
		await group.getByRole("radio", { name: "Dark" }).tap();
		await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
		expect(await A.pageLuminance(page)).toBeLessThan(0.05);
		await expect(
			page.locator('meta[name="theme-color"]').first(),
		).toHaveAttribute("content", "#090b12");
		await A.settled(page);
		await page.reload();
		await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
		await expect(group.getByRole("radio", { name: "Dark" })).toHaveAttribute(
			"aria-checked",
			"true",
		);
		await page.emulateMedia({ colorScheme: "light" });
		expect(
			await page
				.locator(".p-settings")
				.evaluate(() =>
					getComputedStyle(document.documentElement)
						.getPropertyValue("--m-bg")
						.trim(),
				),
		).toBe("#090b12");
		await group.getByRole("radio", { name: "System" }).tap();
		await expect(page.locator("html")).not.toHaveAttribute("data-theme", /.*/);
		expect(await A.pageLuminance(page)).toBeGreaterThan(0.8);
	});
});
