import type { Locator, Page } from "@playwright/test";
import {
	agentId,
	expect,
	localhostBase,
	ready,
	resetPasskeys,
	test,
} from "./fixtures.ts";
import { mockRealtime, restoreMock } from "./helpers.ts";
import { softAuthenticator } from "./soft-webauthn.ts";

type Pt = { x: number; y: number };
type Sliding = { getOpenAmount(): Promise<number> };

const touch = (page: Page, type: string, p: Pt) =>
	page.evaluate(
		([tName, x, y]) => {
			const w = window as unknown as { __touchTarget?: Element };
			if (tName === "touchstart")
				w.__touchTarget = document.elementFromPoint(x, y) ?? document.body;
			const target = w.__touchTarget ?? document.body;
			const t = {
				identifier: 1,
				target,
				clientX: x,
				clientY: y,
				pageX: x,
				pageY: y,
			};
			const e = new Event(tName, { bubbles: true, cancelable: true });
			Object.defineProperty(e, "touches", {
				value: tName === "touchend" ? [] : [t],
			});
			Object.defineProperty(e, "changedTouches", { value: [t] });
			target.dispatchEvent(e);
		},
		[type, p.x, p.y] as const,
	);

async function drag(page: Page, from: Pt, to: Pt, steps = 10, ms = 16) {
	await touch(page, "touchstart", from);
	for (let i = 1; i <= steps; i++) {
		await touch(page, "touchmove", {
			x: from.x + ((to.x - from.x) * i) / steps,
			y: from.y + ((to.y - from.y) * i) / steps,
		});
		await page.waitForTimeout(ms);
	}
	await touch(page, "touchend", to);
}

async function mouseDrag(
	page: Page,
	x: number,
	y0: number,
	y1: number,
	steps: number,
	ms: number,
) {
	await page.mouse.move(x, y0);
	await page.mouse.down();
	for (let i = 1; i <= steps; i++) {
		await page.mouse.move(x, y0 + ((y1 - y0) * i) / steps);
		await page.waitForTimeout(ms);
	}
	await page.mouse.up();
}

const tile = (page: Page, name?: string) =>
	page.getByTestId("wall-tile").filter({ hasText: name });

async function home(page: Page) {
	await ready(page);
	await expect(tile(page).first()).toBeVisible();
	const tip = page.getByRole("button", { name: "Dismiss tip" });
	if (await tip.count()) await tip.tap();
}

async function longPress(target: Locator, menu: Locator) {
	await target.tap({ trial: true });
	const finger = await target.elementHandle();
	if (!finger) throw new Error("Long-press target disappeared");
	try {
		await finger.evaluate((el) => {
			const box = el.getBoundingClientRect();
			const ev = new Event("touchstart", { bubbles: true });
			Object.defineProperty(ev, "touches", {
				value: [
					{ clientX: box.x + box.width / 2, clientY: box.y + box.height / 2 },
				],
			});
			el.dispatchEvent(ev);
		});
		await expect(menu).toBeVisible();
	} finally {
		await finger.evaluate((el) =>
			el.dispatchEvent(new Event("touchend", { bubbles: true })),
		);
		await finger.dispose();
	}
}

const node = (page: Page, id: string) =>
	page
		.getByRole("complementary", { name: "Workspace" })
		.locator(`[data-tree-node="${id}"]`);
const title = (page: Page) => page.locator(".p-nav-title h1");

async function openSession(page: Page, name = "codex@apparish") {
	await home(page);
	await tile(page, name).first().tap();
	await expect(title(page)).toHaveText(name);
	await page.waitForTimeout(500);
}

/** The tree of the wide layout: its rows have the swipe actions. */
async function sidebarAgent(page: Page, name: string) {
	await page.setViewportSize({ width: 669, height: 951 });
	await home(page);
	const project = node(page, "m:studio/p:apparish").locator("ion-item");
	await project.tap();
	await expect(project).toHaveAttribute("aria-expanded", "true");
	const row = page
		.locator("[data-tree-node] ion-item[data-agent]", { hasText: name })
		.first();
	const sliding = row.locator("xpath=ancestor::ion-item-sliding");
	await expect(sliding).toBeAttached();
	await row.scrollIntoViewIfNeeded();
	const b = (await row.boundingBox())!;
	return {
		row,
		sliding,
		left: b.x,
		right: b.x + b.width,
		y: b.y + b.height / 2,
	};
}

test.describe("ios gestures", () => {
	test("pull to refresh reads the agent wall again, and a long press opens the menu of a tile", async ({
		page,
	}) => {
		await page.setViewportSize({ width: 375, height: 812 });
		await home(page);
		// Home has pull to refresh (web/DESIGN.md): a pull from the top of the
		// wall asks the server again.
		await expect(page.getByTestId("pull-refresh")).toHaveCount(1);
		let reads = 0;
		page.on("request", (r) => {
			if (/\/api\/v1\/agents\?/.test(r.url())) reads++;
		});
		await drag(page, { x: 190, y: 230 }, { x: 190, y: 560 }, 20, 30);
		await expect.poll(() => reads).toBeGreaterThan(0);
		await page.waitForTimeout(600);

		const sheet = page.getByTestId("actions");
		await longPress(tile(page, "codex@apparish").first(), sheet);
		await expect(sheet).toContainText("codex@apparish");
		await sheet.getByRole("button", { name: "Cancel" }).tap();
		await expect(sheet).toHaveCount(0);
		await expect(page).not.toHaveURL(/#\/a\//);
	});

	test("Home: pin an agent from its long-press menu, and unpin it", async ({
		page,
	}) => {
		await page.setViewportSize({ width: 375, height: 812 });
		await home(page);
		const sheet = page.getByTestId("actions");
		const pinned = page.getByRole("region", { name: "Pinned", exact: true });
		const idle = page
			.getByRole("region", { name: "Done", exact: true })
			.getByTestId("wall-tile")
			.first();
		const id = (await idle.getAttribute("data-agent"))!;
		const one = page.locator(`[data-testid="wall-tile"][data-agent="${id}"]`);
		await expect(pinned).toHaveCount(0);
		await longPress(idle, sheet);
		await sheet.getByRole("button", { name: "Pin", exact: true }).tap();
		await expect(pinned.locator(`[data-agent="${id}"]`)).toBeVisible();
		await expect(one).toHaveCount(1);

		await page.reload();
		await expect(pinned.locator(`[data-agent="${id}"]`)).toBeVisible();
		await longPress(one, sheet);
		await sheet.getByRole("button", { name: "Unpin", exact: true }).tap();
		await expect(pinned).toHaveCount(0);
		await expect(one).toHaveCount(1);
	});

	test("composer at 320px: a one-line placeholder and a whole Send circle", async ({
		page,
	}) => {
		await page.setViewportSize({ width: 320, height: 640 });
		await home(page);
		await openSession(page);
		const field = page.locator(".m-composer .composer-input").last();
		const height = () => field.evaluate((el) => el.clientHeight);
		await expect(field).toHaveAttribute("placeholder", /^Write to /);
		const empty = await height();
		await field.fill("hi");
		await expect.poll(height).toBe(empty);

		const send = page.locator(".m-composer .m-send").last();
		await expect(send).toBeEnabled();
		// The painted circle is inside every box that clips it.
		const cut = await send.evaluate((el) => {
			const css = getComputedStyle(el);
			const r = el.getBoundingClientRect();
			const edge =
				css.backgroundClip === "padding-box"
					? Number.parseFloat(css.borderTopWidth)
					: 0;
			const out: string[] = [];
			for (let p = el.parentElement; p; p = p.parentElement) {
				if (getComputedStyle(p).overflowY === "visible") continue;
				const b = p.getBoundingClientRect();
				if (r.top + edge < b.top - 0.5 || r.bottom - edge > b.bottom + 0.5)
					out.push(p.className);
			}
			return { edge, out };
		});
		expect(cut).toEqual({ edge: 6, out: [] });
	});

	test("sidebar: long press a machine, and swipe left for the row actions", async ({
		page,
	}) => {
		const { sliding, right, y } = await sidebarAgent(page, "codex@apparish");
		await drag(page, { x: right - 20, y }, { x: right - 200, y }, 14, 20);
		await expect
			.poll(() =>
				sliding.evaluate((e) => (e as unknown as Sliding).getOpenAmount()),
			)
			.toBeGreaterThan(0);
		await expect(
			sliding.locator("ion-item-option", { hasText: "Open" }),
		).toBeVisible();

		const sheet = page.getByTestId("actions");
		await longPress(node(page, "m:studio").locator("ion-item"), sheet);
		await expect(sheet).toContainText("Message everyone on studio");
		await sheet.getByRole("button", { name: "Cancel" }).tap();
	});

	test("sidebar: swipe right to pin an agent", async ({ page }) => {
		const { sliding, left, y } = await sidebarAgent(page, "codex@apparish");
		await drag(page, { x: left + 20, y }, { x: left + 130, y });
		await expect
			.poll(() =>
				sliding.evaluate((e) => (e as unknown as Sliding).getOpenAmount()),
			)
			.toBeLessThan(0);
		await sliding.locator("ion-item-option", { hasText: "Pin" }).tap();
		await expect(
			page.locator(".p-section h2", { hasText: "Pinned" }),
		).toBeVisible();
	});

	test("session: a sideways drag keeps the page; a drag from the left edge goes back", async ({
		page,
	}) => {
		await page.setViewportSize({ width: 375, height: 812 });
		await openSession(page);
		await page.getByRole("button", { name: /^Delivery: / }).tap();
		await page.getByRole("menuitem", { name: "Send now" }).tap();
		const y = 420;
		// A drag that starts in the conversation, also one that starts in the
		// 50 px zone of Ionic but past the page gutter, does not move the page.
		for (const x of [125, 40]) {
			await drag(page, { x, y }, { x: 320, y: y + 5 }, 12, 20);
			await page.waitForTimeout(600);
			await expect(page).toHaveURL(/#\/a\//);
			await expect(title(page)).toBeVisible();
		}
		const scroll = page.locator(".ds-scroller--phone > div:first-child").last();
		await expect(scroll).toHaveCSS("overflow-x", "hidden");

		// A short drag from the edge springs back.
		await drag(page, { x: 4, y }, { x: 60, y }, 12, 30);
		await page.waitForTimeout(800);
		await expect(page).toHaveURL(/#\/a\//);
		await expect(title(page)).toBeVisible();

		// A long drag from the edge goes back, and browser history follows.
		await drag(page, { x: 4, y }, { x: 320, y }, 12, 20);
		await expect(page).not.toHaveURL(/#\/a\//);
		await expect(tile(page).first()).toBeVisible();
		await page.goForward();
		await expect(title(page)).toHaveText("codex@apparish");
	});

	test("a page that opens during a swipe back: Back leaves it", async ({
		page,
	}) => {
		await page.setViewportSize({ width: 375, height: 812 });
		await openSession(page);
		const y = 420;
		await touch(page, "touchstart", { x: 4, y });
		for (let x = 30; x <= 320; x += 29) {
			await touch(page, "touchmove", { x, y });
			await page.waitForTimeout(20);
		}
		await tile(page, "apparish-auth")
			.first()
			.evaluate((el) => (el as HTMLElement).click());
		await page.waitForTimeout(300);
		await touch(page, "touchend", { x: 320, y });
		const pages = () =>
			page.evaluate(() =>
				(
					document.querySelector("ion-nav") as unknown as {
						getLength(): Promise<number>;
					}
				).getLength(),
			);
		await expect.poll(pages).toBe(3);
		await expect(title(page).last()).toHaveText("apparish-auth");
		await page.goBack();
		await expect.poll(pages).toBe(2);
		await expect(title(page)).toHaveText("codex@apparish");
	});

	test("a slow navigation is not taken over by a reload for a cancelled chunk", async ({
		page,
		errors,
	}) => {
		await home(page);
		let asked = false;
		await page.route(/\/_app\/UsageView\.[^/]+\.js$/, () => {
			asked = true;
		});
		await page.evaluate(() => (location.hash = "#/usage"));
		await expect.poll(() => asked).toBe(true);
		let loads = 0;
		await page.route(/\/\?next$/, async (r) => {
			loads++;
			await new Promise((ok) => setTimeout(ok, 4000));
			await r.continue();
		});
		await page.goto("/?next");
		await expect(tile(page).first()).toBeVisible();
		expect(loads).toBe(1);
		expect(page.url()).toContain("/?next");
		errors.splice(
			0,
			errors.length,
			...errors.filter(
				(e) => !/module script failed|dynamically imported/i.test(e),
			),
		);
	});

	test("long-press message, group composer sheet drag, and WebKit Prove Human approval", async ({
		page,
	}) => {
		await openSession(page, "omp@apparish");
		const sheet = page.getByTestId("actions");
		await longPress(
			page.locator(".p-agent .ds-turn--assistant .ds-parts p").last(),
			sheet,
		);
		await expect(
			sheet.getByRole("button", { name: "Copy", exact: true }),
		).toBeVisible();
		await sheet.getByRole("button", { name: "Cancel" }).tap();

		await page.goto("/#/n/m%3Astudio");
		const modal = page.locator("ion-modal");
		await expect(
			modal.getByRole("heading", { name: "studio", exact: true }),
		).toBeVisible();
		await page.waitForTimeout(500);
		const top = () =>
			modal.evaluate(
				(m) =>
					m.shadowRoot!.querySelector(".modal-wrapper")!.getBoundingClientRect()
						.top,
			);
		// The message field is in view without a drag.
		await expect(modal.locator(".m-composer textarea")).toBeInViewport();
		await mouseDrag(page, 190, (await top()) + 10, 790, 5, 10);
		await expect(modal).toHaveCount(0);
	});

	test("WebKit Prove Human approval", async ({ page, request }) => {
		test.skip(process.platform === "linux", "no WebAuthn in Linux WebKit");
		await resetPasskeys(request);
		await softAuthenticator(page);
		const id = await agentId(request, "name=apparish-auth");
		await mockRealtime(request, { action: "needs-you", id, tool: "Bash" });
		try {
			await page.goto(
				`${localhostBase()}/#/approval/${encodeURIComponent(id)}`,
			);
			await page
				.locator(".prompt-inline .approval-card")
				.getByRole("button", {
					name: /^Allow once( · (?:Face ID|Touch ID|passkey))?$/,
				})
				.tap();
			const prove = page.getByRole("dialog", { name: "Confirm it's you" });
			await prove.getByRole("button", { name: "Prove with passkey" }).tap();
			await expect(prove).toHaveCount(0);
			await expect(page.locator(".prompt-outcome")).toContainText(
				/Allowed once by You · .+ on .+ · \d/,
			);
		} finally {
			await restoreMock(request);
		}
	});
});
