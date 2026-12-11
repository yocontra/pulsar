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

async function touch(page: Page, type: string, p: Pt) {
	await page.evaluate(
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
}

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
			const event = new Event("touchstart", { bubbles: true });
			Object.defineProperty(event, "touches", {
				value: [
					{ clientX: box.x + box.width / 2, clientY: box.y + box.height / 2 },
				],
			});
			el.dispatchEvent(event);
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
	test("Send now priority fits and sideways drag preserves session", async ({
		page,
	}) => {
		await page.setViewportSize({ width: 375, height: 812 });
		await openSession(page);
		const now = page.getByRole("radio", { name: "Send now" });
		await now.tap();
		await expect(now).toHaveAttribute("aria-checked", "true");
		await expect(page.locator("ion-nav")).toHaveJSProperty(
			"swipeGesture",
			false,
		);
		for (const x of [4, 125]) {
			await drag(page, { x, y: 420 }, { x: 320, y: 425 }, 12, 20);
			await expect(page).toHaveURL(/#\/a\//);
		}
		await page.goBack();
		await expect(node(page, "m:studio")).toBeVisible();
		await page.goForward();
		await expect(title(page)).toHaveText("codex@apparish");
	});

	test("swipe actions Open and Pin work on agent rows", async ({ page }) => {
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
		await drag(page, { x: 330, y: cy }, { x: 150, y: cy }, 14, 20);
		await expect
			.poll(() =>
				sliding.evaluate((e) => (e as unknown as Sliding).getOpenAmount()),
			)
			.toBeGreaterThan(0);
		await expect(
			sliding.locator("ion-item-option", { hasText: "Open" }),
		).toBeVisible();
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

	test("long-press message and machine open action sheets; no pull-to-refresh", async ({
		page,
	}) => {
		await home(page);
		await expect(page.locator("ion-refresher")).toHaveCount(0);
		let trees = 0;
		page.on("request", (r) => {
			if (/\/api\/v1\/tree\b/.test(r.url())) trees++;
		});
		await drag(page, { x: 190, y: 230 }, { x: 190, y: 560 }, 20, 30);
		await page.waitForTimeout(800);
		expect(trees).toBe(0);

		const sheet = page.getByTestId("actions");
		await longPress(node(page, "m:studio").locator("ion-item"), sheet);
		await expect(sheet).toContainText("Message Everyone on studio");
		await sheet.getByRole("button", { name: "Cancel" }).tap();
		await expect(sheet).toHaveCount(0);

		await openSession(page, "omp@apparish");
		await longPress(
			page.locator(".p-agent .ds-turn--assistant .ds-parts p").last(),
			sheet,
		);
		await expect(
			sheet.getByRole("button", { name: "Copy", exact: true }),
		).toBeVisible();
		await sheet.getByRole("button", { name: "Cancel" }).tap();
	});

	test("group composer sheet drags from medium detent to large and dismisses", async ({
		page,
	}) => {
		await home(page);
		await page.goto("/#/n/m%3Astudio");
		const modal = page.locator("ion-modal");
		await expect(
			modal.getByRole("heading", { name: "Everyone on studio" }),
		).toBeVisible();
		await page.waitForTimeout(600);
		const top = () =>
			modal.evaluate(
				(m) =>
					m.shadowRoot!.querySelector(".modal-wrapper")!.getBoundingClientRect()
						.top,
			);
		const before = await top();
		await mouseDrag(page, 190, before + 10, 40, 12, 30);
		await page.waitForTimeout(700);
		expect(await top()).toBeLessThan(before - 100);
		await mouseDrag(page, 190, (await top()) + 10, 790, 5, 10);
		await expect(modal).toHaveCount(0);
	});

	test("Prove Human in WebKit registers passkey and answers inline approval", async ({
		page,
		request,
	}) => {
		test.skip(process.platform === "linux", "no WebAuthn in Linux WebKit");
		await resetPasskeys(request);
		await softAuthenticator(page);
		const id = await agentId(request, "name=apparish-auth");
		await mockRealtime(request, { action: "needs-you", id, tool: "Bash" });
		try {
			await page.goto(
				`${localhostBase()}/#/approval/${encodeURIComponent(id)}`,
			);
			const card = page.locator(".prompt-inline .approval-card");
			await card
				.getByRole("button", { name: /^Allow once( · Face ID)?$/ })
				.tap();
			const prove = page.getByRole("dialog", { name: "Prove Human" });
			await expect(prove).toContainText("To answer this prompt");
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

test("Home skeleton lands on loaded layout pixels", async ({ page }) => {
	test.skip(process.platform === "linux", "tuned to Apple's fonts");
	await page.route("**/api/v1/attention**", (r) =>
		r.fulfill({ json: { items: [], total: 0 } }),
	);
	let release!: () => void;
	const held = new Promise<void>((r) => {
		release = r;
	});
	await page.route(/\/api\/v1\/tree(\?|$)/, async (r) => {
		await held;
		await r.continue();
	});
	await page.goto("/");
	const box = async (sel: string, i = 0) =>
		(await page.locator(sel).nth(i).boundingBox())!;
	await expect(page.locator("[data-sk=row]").first()).toBeVisible();
	await page.waitForTimeout(300);
	const skHead = await box("[data-sk=section] h2");
	const skRow = await box("[data-sk=row]", 0);
	release();
	await expect(page.locator('[data-node="m:studio"]')).toBeVisible();
	await page.waitForTimeout(300);
	const hs = await page.locator(".p-vrow.is-section h2").allTextContents();
	const realHead = await box(
		".p-vrow.is-section h2",
		Math.max(0, hs.indexOf("Machines")),
	);
	const realRow = await box(".p-vrow.is-node", 0);
	expect(Math.abs(skHead.x - realHead.x)).toBeLessThanOrEqual(1);
	expect(Math.abs(skRow.x - realRow.x)).toBeLessThanOrEqual(1);
	expect(
		Math.abs(skRow.y + (realHead.y - skHead.y) - realRow.y),
	).toBeLessThanOrEqual(1);
});
