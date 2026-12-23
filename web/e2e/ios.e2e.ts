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

async function home(page: Page) {
	await ready(page);
	await expect(page.locator("ion-item-sliding").first()).toBeAttached();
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
	page.locator(`[data-tree-node="${id}"]`);
const title = (page: Page) => page.locator(".p-nav-title h1");

async function openSession(page: Page, name = "codex@apparish") {
	await home(page);
	await node(page, "m:studio/p:apparish").locator("ion-item").tap();
	await page
		.locator("[data-tree-node] ion-item[data-agent]", { hasText: name })
		.first()
		.tap();
	await expect(title(page)).toHaveText(name);
	await page.waitForTimeout(500);
}

test.describe("ios gestures", () => {
	test("Send now, sideways drag, swipe actions Open/Pin, and pull to refresh", async ({
		page,
	}) => {
		await page.setViewportSize({ width: 375, height: 812 });
		await home(page);
		// Home has pull to refresh (web/DESIGN.md): a pull from the top of the
		// list asks the server again.
		await expect(page.getByTestId("pull-refresh")).toHaveCount(1);
		let trees = 0;
		page.on("request", (r) => {
			if (/\/api\/v1\/tree\b/.test(r.url())) trees++;
		});
		await drag(page, { x: 190, y: 230 }, { x: 190, y: 560 }, 20, 30);
		await expect.poll(() => trees).toBeGreaterThan(0);
		await page.waitForTimeout(600);

		const sheet = page.getByTestId("actions");
		await longPress(node(page, "m:studio").locator("ion-item"), sheet);
		await expect(sheet).toContainText("Message everyone on studio");
		await sheet.getByRole("button", { name: "Cancel" }).tap();

		await node(page, "m:studio/p:apparish").locator("ion-item").tap();
		const row = page
			.locator("[data-tree-node] ion-item[data-agent]", {
				hasText: "codex@apparish",
			})
			.first();
		const b = (await row.boundingBox())!;
		const cy = b.y + b.height / 2;
		const sliding = row.locator("xpath=ancestor::ion-item-sliding");
		await drag(page, { x: 330, y: cy }, { x: 150, y: cy }, 14, 20);
		await expect
			.poll(() =>
				sliding.evaluate((e) => (e as unknown as Sliding).getOpenAmount()),
			)
			.toBeGreaterThan(0);
	});

	test("swipe right to pin an agent", async ({ page }) => {
		await page.setViewportSize({ width: 375, height: 812 });
		await home(page);
		await node(page, "m:studio/p:apparish").locator("ion-item").tap();
		const row = page
			.locator("[data-tree-node] ion-item[data-agent]", {
				hasText: "codex@apparish",
			})
			.first();
		const b = (await row.boundingBox())!;
		const cy = b.y + b.height / 2;
		const sliding = row.locator("xpath=ancestor::ion-item-sliding");
		await drag(page, { x: 30, y: cy }, { x: 140, y: cy });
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
		await expect(node(page, "m:studio")).toBeVisible();
		await page.goForward();
		await expect(title(page)).toHaveText("codex@apparish");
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
			modal.getByRole("heading", { name: "Everyone on studio" }),
		).toBeVisible();
		await page.waitForTimeout(500);
		const top = () =>
			modal.evaluate(
				(m) =>
					m.shadowRoot!.querySelector(".modal-wrapper")!.getBoundingClientRect()
						.top,
			);
		const before = await top();
		await mouseDrag(page, 190, before + 10, 40, 12, 30);
		await page.waitForTimeout(600);
		expect(await top()).toBeLessThan(before - 100);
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
