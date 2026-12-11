import type { Locator, Page } from "@playwright/test";
import { agentId, expect, ready, test } from "./fixtures.ts";
import { isPhone, setupPasskey } from "./helpers.ts";
import * as A from "./ui-audit.ts";

type Screen = [
	name: string,
	open: (page: Page, id: string) => Promise<void>,
	title?: string,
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
) =>
	expect
		.poll(async () => Math.abs((await fn(a)) - ((await fn(b)) + offset)))
		.toBeLessThanOrEqual(max);

test.describe("UI invariants", () => {
	for (const scheme of ["light", "dark"] as const) {
		test(`cursors, AA contrast, and screenshots, ${scheme}`, async ({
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
			for (const [name, open, sheetTitle] of phone
				? PHONE_SCREENS
				: DESKTOP_SCREENS) {
				await open(page, id);
				if (scheme === "light") await A.expectPointerCursors(page, name);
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
				} else await page.waitForTimeout(300);
				const session =
					!phone && name === "session"
						? await page.locator(".d-main .session").boundingBox()
						: null;
				const lum = await A.pageLuminance(
					page,
					box
						? { x: box.x + box.width / 2, y: box.y + box.height / 2 }
						: phone && name === "agent"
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
	}
});

test.describe("desktop UI", () => {
	test("tight layout, settings inset/nav, alignment, and shortcut chip", async ({
		page,
		request,
		context,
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
		await page.setViewportSize({ width: 1440, height: 900 });
		const project = page.locator('[data-node="m:studio/p:apparish"]');
		await expect(project.locator(".ds-needs-badge")).toBeVisible();
		await project.locator(".chev").click();
		const row = page.locator(".d-row.agent:has(.ds-status--plain)").first();
		await row.waitFor();
		await nearGap(A.midY, row.locator(".ds-avatar"), row, 1);
		await nearGap(
			A.baselineY,
			row.locator(".d-name"),
			row.locator(".ds-status-text"),
			1,
		);
		const broadcast = page.locator(".d-nav-item", { hasText: "Broadcast" });
		await expect(broadcast.locator(".ds-kbd")).toHaveAttribute(
			"aria-hidden",
			"true",
		);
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
		expect(new Set(insetsList)).toEqual(new Set([insetsList[0]]));
		const nav = page.getByRole("navigation", { name: "Settings sections" });
		await nav.getByRole("button", { name: "Machines" }).click();
		await expect(nav.locator('[aria-current="true"]')).toHaveText("Machines");
	});

	test("Appearance pre-paint and resizable sidebar persist across reload", async ({
		page,
	}) => {
		test.skip(isPhone(), "desktop only");
		await page.emulateMedia({ colorScheme: "light" });
		await ready(page);
		const h = page.getByRole("separator", { name: "Resize sidebar" });
		const side = () =>
			page
				.locator("aside.d-side")
				.first()
				.evaluate((e) => Math.round(e.getBoundingClientRect().width));
		expect(await side()).toBe(296);
		await h.focus();
		for (let i = 0; i < 4; i++) await page.keyboard.press("ArrowRight");
		expect(await side()).toBe(360);
		await page.getByRole("button", { name: "Settings" }).first().click();
		await page
			.getByRole("radiogroup", { name: "Appearance" })
			.getByRole("radio", { name: "Dark" })
			.click();
		await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
		await A.settled(page);
		await page.reload();
		await page.locator('[data-node="m:studio"]').waitFor();
		await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
		expect(await A.pageLuminance(page)).toBeLessThan(0.05);
		expect(await side()).toBe(360);
		await h.dblclick();
		expect(await side()).toBe(296);
	});
});

test.describe("phone UI", () => {
	test("bars fit, rows align, keyboard hints hide, and appearance persists", async ({
		page,
		request,
	}) => {
		test.skip(!isPhone(), "phone only");
		await page.setViewportSize({ width: 375, height: 812 });
		await insets(page, 50, 34);
		const ins = { top: 50, bottom: 34 };
		const id = await agentId(request, "name=codex@apparish");
		await phoneHome(page);
		await expect(page.locator("ion-segment")).toHaveCount(0);
		await openSess(page, id);
		await A.expectBarInside(page.locator(".m-composer"), "agent composer", ins);
		await page.goto("/#/needs");
		const needs = page.locator(".p-row.is-needs").first();
		await needs.waitFor();
		await nearGap(A.midY, needs.locator(".p-lead"), needs, 1);
		expect(
			await page.evaluate(() => {
				const k = document.createElement("kbd");
				k.className = "ds-kbd";
				document.body.append(k);
				return getComputedStyle(k).display;
			}),
		).toBe("none");
		await page.emulateMedia({ colorScheme: "light" });
		await page.goto("/#/settings");
		const group = page.getByRole("radiogroup", { name: "Appearance" });
		await group.getByRole("radio", { name: "Dark" }).tap();
		await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
		await A.settled(page);
		await page.reload();
		await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
		await group.getByRole("radio", { name: "System" }).tap();
		expect(await A.pageLuminance(page)).toBeGreaterThan(0.8);
	});
});
