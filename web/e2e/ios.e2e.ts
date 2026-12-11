import type { Locator, Page } from "@playwright/test";
import { expectIonicStyledUnderCsp } from "./csp-phone.ts";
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
		([type, x, y]) => {
			const w = window as unknown as { __touchTarget?: Element };
			if (type === "touchstart")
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
			const e = new Event(type, { bubbles: true, cancelable: true });
			Object.defineProperty(e, "touches", {
				value: type === "touchend" ? [] : [t],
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

async function center(l: Locator): Promise<Pt> {
	const b = (await l.boundingBox())!;
	return { x: b.x + b.width / 2, y: b.y + b.height / 2 };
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
const agentRow = (page: Page, name = "codex@apparish") =>
	page
		.locator("[data-tree-node] ion-item[data-agent]", { hasText: name })
		.first();

async function openSession(page: Page, name = "codex@apparish") {
	await home(page);
	await node(page, "m:studio/p:apparish").locator("ion-item").tap();
	await agentRow(page, name).tap();
	await expect(title(page)).toHaveText(name);
	await expect(page.getByRole("button", { name: "Back" }).last()).toBeVisible();
	await page.waitForTimeout(700);
}

test.describe("ios gestures", () => {
	test("Send now is visible for a busy Codex session", async ({ page }) => {
		await page.setViewportSize({ width: 375, height: 812 });
		await openSession(page);
		const picker = page.getByRole("radiogroup", { name: "Priority" });
		expect(
			await picker.evaluate((el) => {
				const g = el.getBoundingClientRect();
				return [...el.querySelectorAll("button")].every((b) => {
					const r = b.getBoundingClientRect();
					return (
						r.height >= 44 &&
						r.top >= g.top &&
						r.bottom <= g.bottom &&
						r.left >= 0 &&
						r.right <= innerWidth
					);
				});
			}),
		).toBe(true);
		const now = page.getByRole("radio", { name: "Send now" });
		await now.tap();
		await expect(now).toHaveAttribute("aria-checked", "true");
		await expect(
			page.getByRole("radio", { name: "Next turn" }),
		).toHaveAttribute("aria-checked", "false");
	});

	test("Ionic is styled under the strict CSP (WebKit)", async ({ page }) => {
		await home(page);
		await expectIonicStyledUnderCsp(page);
	});

	test("a sideways drag keeps the conversation in place", async ({ page }) => {
		await openSession(page);
		await expect(page.locator("ion-nav")).toHaveJSProperty(
			"swipeGesture",
			false,
		);
		for (const x of [4, 125]) {
			await drag(page, { x, y: 420 }, { x: 320, y: 425 }, 12, 20);
			await expect(page).toHaveURL(/#\/a\//);
			await expect(title(page)).toBeVisible();
		}
		await expect(
			page.locator(".ds-scroller--phone > div:first-child").last(),
		).toHaveCSS("overflow-x", "hidden");
		await page.goBack();
		await expect(node(page, "m:studio")).toBeVisible();
		await page.goForward();
		await expect(title(page)).toHaveText("codex@apparish");
	});

	test("swipe actions: Open and Stop trail", async ({ page }) => {
		await home(page);
		await node(page, "m:studio/p:apparish").locator("ion-item").tap();
		const row = agentRow(page);
		const c = await center(row);
		const sliding = row.locator("xpath=ancestor::ion-item-sliding");
		await drag(page, { x: 330, y: c.y }, { x: 150, y: c.y }, 14, 20);
		await expect
			.poll(() =>
				sliding.evaluate((e) => (e as unknown as Sliding).getOpenAmount()),
			)
			.toBeGreaterThan(0);
		await expect(
			sliding.locator("ion-item-option", { hasText: "Open" }),
		).toBeVisible();
	});

	test("swipe actions: Pin leads", async ({ page }) => {
		await home(page);
		await node(page, "m:studio/p:apparish").locator("ion-item").tap();
		const row = agentRow(page);
		const d = await center(row);
		const sliding = row.locator("xpath=ancestor::ion-item-sliding");
		await drag(page, { x: 30, y: d.y }, { x: 140, y: d.y });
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

	test("long-press a message: Copy in an action sheet, no copy row", async ({
		page,
	}) => {
		await openSession(page, "omp@apparish");
		await expect(page.locator(".p-agent .ds-msg-actions")).toHaveCount(0);
		const sheet = page.getByTestId("actions");
		await longPress(
			page.locator(".p-agent .ds-turn--assistant .ds-parts p").last(),
			sheet,
		);
		await expect(
			sheet.getByRole("button", { name: "Copy", exact: true }),
		).toBeVisible();
		await sheet.getByRole("button", { name: "Cancel" }).tap();
		await expect(sheet).toHaveCount(0);
	});

	test("long-press opens an action sheet; Cancel closes it", async ({
		page,
	}) => {
		await home(page);
		const sheet = page.getByTestId("actions");
		await longPress(node(page, "m:studio").locator("ion-item"), sheet);
		await expect(sheet).toContainText("Message Everyone on studio");
		await expect(node(page, "m:studio")).toHaveAttribute(
			"data-expanded",
			"true",
		);
		await sheet.getByRole("button", { name: "Cancel" }).tap();
		await expect(sheet).toHaveCount(0);
	});

	test("no pull to refresh: the tree is live, a pull down reads nothing", async ({
		page,
	}) => {
		await home(page);
		await expect(page.locator("ion-refresher")).toHaveCount(0);
		let trees = 0;
		page.on("request", (r) => {
			if (/\/api\/v1\/tree\b/.test(r.url())) trees++;
		});
		await drag(page, { x: 190, y: 230 }, { x: 190, y: 560 }, 20, 30);
		await page.waitForTimeout(1500);
		expect(trees).toBe(0);
	});

	test("sheet: the group composer opens at the medium detent and drags to large", async ({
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
		const now = await top();
		await mouseDrag(page, 190, now + 10, 790, 5, 10);
		await expect(modal).toHaveCount(0);
		await expect(page).not.toHaveURL(/#\/n\//);
	});

	test("an approval opens inline in its agent's conversation (no sheet to swipe away)", async ({
		page,
	}) => {
		await home(page);
		await page.getByTestId("needs-summary").tap();
		await page
			.locator(".p-needs .p-attn", { hasText: "apparish-auth" })
			.first()
			.tap();
		await expect(title(page)).toHaveText("apparish-auth");
		await expect(
			page.locator(".prompt-inline .approval-card"),
		).toBeInViewport();
		await expect(page.locator("ion-modal")).toHaveCount(0);
	});

	test("Prove Human in WebKit: an unproven approve registers a passkey here, then the answer goes on", async ({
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
			await expect(card).toContainText("apparish-auth");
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

test.describe("skeletons", () => {
	test("Home's skeleton lands on the loaded layout's pixels", async ({
		page,
	}) => {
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
		const box = async (sel: string, i = 0) => {
			const b = await page.locator(sel).nth(i).boundingBox();
			if (!b) throw new Error(`no box for ${sel} #${i}`);
			return b;
		};
		await expect(page.locator("[data-sk=row]").first()).toBeVisible();
		await expect(page.getByTestId("home-search")).toBeVisible();
		await page.waitForTimeout(300);
		const sk = {
			head: await box("[data-sk=section] h2"),
			rows: await Promise.all([0, 1, 2].map((i) => box("[data-sk=row]", i))),
			lead: await box("[data-sk=row] [data-sk=lead]"),
			title: await box("[data-sk=row] [data-sk=title]"),
		};
		release();
		await expect(page.locator('[data-node="m:studio"]')).toBeVisible();
		await page.waitForTimeout(300);
		const hs = await page.locator(".p-vrow.is-section h2").allTextContents();
		const real = {
			head: await box(
				".p-vrow.is-section h2",
				Math.max(0, hs.indexOf("Machines")),
			),
			rows: await Promise.all([0, 1, 2].map((i) => box(".p-vrow.is-node", i))),
			lead: await box(".p-vrow.is-node [data-sk=lead]"),
			title: await box(".p-vrow.is-node [data-sk=title]"),
		};
		const near = (a: number, b: number, what: string) =>
			expect(Math.abs(a - b), `${what}: ${a} vs ${b}`).toBeLessThanOrEqual(1);
		const dy = real.head.y - sk.head.y;
		for (const k of ["x", "width", "height"] as const)
			near(sk.head[k], real.head[k], `head ${k}`);
		sk.rows.forEach((r, i) => {
			for (const k of ["x", "width", "height"] as const)
				near(r[k], real.rows[i]![k], `row ${i} ${k}`);
			near(r.y + dy, real.rows[i]!.y, `row ${i} y`);
		});
		for (const [a, b, label] of [
			[sk.lead, real.lead, "lead"],
			[sk.title, real.title, "title"],
		] as const) {
			for (const k of label === "lead"
				? (["x", "width", "height"] as const)
				: (["x", "height"] as const))
				near(a[k], b[k], `${label} ${k}`);
			near(a.y + dy, b.y, `${label} y`);
		}
	});
});
