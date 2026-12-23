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
const screens = (phone: boolean): Screen[] => [
	["home", phone ? phoneHome : ready],
	[phone ? "agent" : "session", openSess],
	[
		"needs you",
		async (p) => {
			await p.goto("/#/needs");
			await p
				.locator(phone ? ".p-attn" : ".d-main")
				.first()
				.waitFor();
		},
	],
	...(phone
		? ([] as Screen[])
		: [
				[
					"palette",
					async (p) => {
						await ready(p);
						await p.keyboard.press("ControlOrMeta+k");
						await p.getByRole("dialog").first().waitFor();
					},
				] as Screen,
			]),
	[
		"settings",
		async (p) => {
			if (phone) await p.goto("/#/settings");
			else {
				await ready(p);
				await p.getByRole("button", { name: "Settings" }).first().click();
				await p
					.getByRole("navigation", { name: "Settings sections" })
					.getByRole("button", { name: "Appearance" })
					.click();
			}
			await p.getByRole("radiogroup", { name: "Appearance" }).waitFor();
		},
	],
	[
		"broadcast",
		async (p) => {
			await (phone ? phoneHome : ready)(p);
			if (phone) await p.getByRole("button", { name: "Message agents" }).tap();
			else await p.keyboard.press("ControlOrMeta+Shift+b");
			await p.getByTestId("match-count").waitFor();
		},
		phone ? "Message agents" : undefined,
	],
];
const nearGap = (
	fn: (l: Locator) => Promise<number>,
	a: Locator,
	b: Locator,
	max: number,
) =>
	expect
		.poll(async () => Math.abs((await fn(a)) - (await fn(b))))
		.toBeLessThanOrEqual(max);

test.describe("UI invariants", () => {
	test("desktop session titles stay centered in their header row", async ({
		page,
		request,
	}) => {
		test.skip(isPhone());
		await page.setViewportSize({ width: 1280, height: 800 });
		await page.goto("/#/new");
		const header = page.locator(".ld-desktop .session-header");
		await nearGap(
			A.midY,
			header.getByRole("heading", { name: "New agent" }),
			header,
			1,
		);
		await openSess(page, await agentId(request, "name=apparish-auth"));
		const row = page.locator(".session-header .d-sh-top");
		await nearGap(A.midY, row.locator("h1"), row, 1);
	});

	for (const scheme of ["light", "dark"] as const) {
		test(`cursors, AA contrast, and screenshots, ${scheme}`, async ({
			page,
			request,
			errors,
		}, info) => {
			const phone = isPhone();
			await page.emulateMedia({ colorScheme: scheme });
			if (phone)
				await A.setInsets(page, { top: 50, bottom: 34, fontSize: 17 }, true);
			const id = await agentId(
				request,
				phone ? "name=codex@apparish" : "name=apparish-auth",
			);
			for (const [name, open, sheetTitle] of screens(phone)) {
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
				if (phone)
					errors.push(
						...errors
							.splice(before)
							.filter((e) => !/^Refused to apply a stylesheet/.test(e)),
					);
				await info.attach(`${name}-${scheme}`, {
					body,
					contentType: "image/png",
				});
			}
		});
	}
});

test("UI geometry, sidebar resize, and Appearance persistence", async ({
	page,
	request,
	context,
}) => {
	const phone = isPhone();
	if (phone) {
		await page.setViewportSize({ width: 375, height: 812 });
		await A.setInsets(page, { top: 50, bottom: 34, fontSize: 17 }, true);
		await phoneHome(page);
		await expect(page.locator("ion-segment")).toHaveCount(0);
		await openSess(page, await agentId(request, "name=codex@apparish"));
		// The dock goes into the bottom inset on purpose; its controls stay above
		// the home indicator bar (5 px high, 8 px from the edge).
		await A.expectBarInside(page.locator(".m-composer"), "agent composer", {
			top: 50,
			bottom: 14,
		});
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
		return;
	}

	await page.setViewportSize({ width: 1024, height: 700 });
	await openSess(page, await agentId(request, "name=apparish-auth"));
	const send = page.getByRole("button", { name: /^(?:Send|Queue message)$/ });
	await expect(send).toBeDisabled();
	expect(await send.evaluate((e) => getComputedStyle(e).cursor)).toBe(
		"not-allowed",
	);
	await A.expectBarInside(page.locator(".d-main .composer"), "composer");
	await page.setViewportSize({ width: 1440, height: 900 });
	const project = page.locator('[data-node="m:studio/p:apparish"]');
	// The tree opens the project of the open agent: the count of waiting
	// agents is on a closed project only.
	await expect(project).toHaveAttribute("aria-expanded", "true");
	await expect(project.locator(".ds-needs-badge")).toHaveCount(0);
	await project.locator(".chev").click();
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
	await setupPasskey(page, request, context);
	await page.reload();
	await page.getByRole("button", { name: "Settings" }).first().click();
	const setRows = page.locator(".d-settings .d-set-card > .d-set-row:visible");
	// The section loads after the dialog opens.
	await setRows.first().waitFor();
	const insetsList = await setRows.evaluateAll((rows) =>
		rows.map((r) =>
			Math.round(
				r.firstElementChild!.getBoundingClientRect().left -
					r.parentElement!.getBoundingClientRect().left,
			),
		),
	);
	expect(new Set(insetsList)).toEqual(new Set([insetsList[0]]));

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
		.getByRole("navigation", { name: "Settings sections" })
		.getByRole("button", { name: "Appearance" })
		.click();
	await page
		.getByRole("radiogroup", { name: "Appearance" })
		.getByRole("radio", { name: "Dark" })
		.click();
	await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
	await A.settled(page);
	await page.reload();
	await page.locator('[data-node="m:studio"]').waitFor();
	await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
	expect(await side()).toBe(360);
	// Settings is in the URL, so the reload opened it again over the sidebar.
	await page.evaluate(() => (location.hash = "#/"));
	await h.dblclick();
	expect(await side()).toBe(296);
});
