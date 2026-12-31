import type { APIRequestContext, Locator, Page } from "@playwright/test";
import { agentId, expect, ready, test } from "./fixtures.ts";
import { apiGet, isPhone, restoreMock } from "./helpers.ts";

type Way = "x" | "backdrop" | "escape";
type Modal = {
	name: string;
	platform?: "desktop" | "phone";
	ways?: Way[];
	open: (p: Page, r: APIRequestContext) => Promise<Locator>;
};

const dialog = (p: Page, name: string) =>
	p.getByRole("dialog", { name, exact: true });
const sheet = async (p: Page) => {
	const m = p.locator("ion-modal.show-modal");
	await expect(m).toHaveCount(1);
	await p.waitForTimeout(400);
	return m;
};

const MODALS: Modal[] = [
	{
		name: "palette",
		platform: "desktop",
		open: async (p) => {
			await ready(p);
			await p.keyboard.press("ControlOrMeta+k");
			return dialog(p, "Search");
		},
	},
	{
		name: "settings",
		platform: "desktop",
		ways: ["x", "backdrop", "escape"],
		open: async (p) => {
			await ready(p);
			await p.getByRole("button", { name: "Settings" }).first().click();
			return dialog(p, "Settings");
		},
	},
	{
		name: "broadcast",
		open: async (p) => {
			await ready(p);
			if (isPhone()) {
				await p.getByRole("button", { name: "Broadcast" }).tap();
				return sheet(p);
			}
			await p.goto("/#/broadcast?s=*");
			return dialog(p, "Broadcast");
		},
	},
	{
		name: "confirm stop",
		platform: "desktop",
		open: async (p, r) => {
			const { items } = await apiGet<{
				items: { id: string; canStop: boolean }[];
			}>(r, "/api/v1/agents?selector=status%3Dbusy&limit=100");
			await p.goto(
				`/#/a/${encodeURIComponent(items.find((a) => a.canStop)!.id)}`,
			);
			await p.getByRole("button", { name: "Stop", exact: true }).click();
			return p.getByRole("alertdialog", { name: "Confirm stop" });
		},
	},
	{
		name: "group sheet",
		platform: "phone",
		ways: ["x", "backdrop"],
		open: async (p) => {
			await ready(p);
			await p.goto("/#/n/m%3Astudio");
			await p.locator("ion-modal h1").waitFor();
			return sheet(p);
		},
	},
	{
		name: "image viewer",
		ways: ["x", "backdrop"],
		open: async (p, r) => {
			await p.goto(
				`/#/a/${encodeURIComponent(await agentId(r, "fixture=blocks"))}`,
			);
			const el = p.locator(".ds-conv .ds-thumb").first();
			await el.scrollIntoViewIfNeeded();
			await (isPhone() ? el.tap() : el.click());
			return p.locator(".ds-lightbox");
		},
	},
];

test.afterEach(({ request }) => restoreMock(request));

test("modals have one Close button and dismiss via X, backdrop, or Escape", async ({
	page,
	request,
}) => {
	const mobile = isPhone();
	for (const m of MODALS) {
		if (
			(m.platform === "desktop" && mobile) ||
			(m.platform === "phone" && !mobile)
		)
			continue;
		for (const way of m.ways ?? [mobile ? "x" : "escape"]) {
			if (way === "escape" && mobile) continue;
			const box = await m.open(page, request);
			await expect(box).toBeVisible();
			await expect(
				box.getByRole("button", { name: /^(Done|Close)$/ }),
			).toHaveCount(1);
			if (way === "x")
				await (mobile
					? box.getByRole("button", { name: "Close", exact: true }).tap()
					: box.getByRole("button", { name: "Close", exact: true }).click());
			else if (way === "escape") await page.keyboard.press("Escape");
			else
				await (mobile
					? page.touchscreen.tap(Math.round(page.viewportSize()!.width / 2), 6)
					: page.mouse.click(6, 6));
			await expect(box, `${m.name} (${way})`).toHaveCount(0);
		}
	}
});

test("focus returns after Escape and send-in-flight blocks dismiss", async ({
	page,
}) => {
	const mobile = isPhone();
	if (!mobile) {
		await ready(page);
		const opener = page.getByRole("button", { name: "Settings" }).first();
		await opener.focus();
		await opener.press("Enter");
		await expect(dialog(page, "Settings")).toBeVisible();
		await page.keyboard.press("Escape");
		await expect(opener).toBeFocused();
	}
	let release!: () => void;
	const held = new Promise<void>((r) => {
		release = r;
	});
	await page.route("**/api/v1/send", async (r) => {
		if (!r.request().postDataJSON()?.dryRun) await held;
		await r.continue();
	});
	await ready(page);
	await page.goto(`/#/broadcast?s=${encodeURIComponent("name=apparish-auth")}`);
	const box = mobile ? await sheet(page) : dialog(page, "Broadcast");
	await page.getByLabel("Message to agents").fill("rebase on main");
	await page.getByRole("button", { name: /^Send to 1/ }).click();
	await expect(
		box.getByRole("button", { name: "Close", exact: true }),
	).toBeDisabled();
	await page.keyboard.press("Escape");
	await expect(box).toBeVisible();
	release();
	await expect(
		(mobile ? box : page).getByRole("dialog", { name: "Message results" }),
	).toBeVisible();
});

async function openViewer(page: Page, request: APIRequestContext) {
	const viewer = await MODALS.find((m) => m.name === "image viewer")!.open(
		page,
		request,
	);
	await expect(viewer).toBeVisible();
	const stage = viewer.locator(".ds-lightbox-stage");
	const touch = (steps: [type: string, id: number, x: number][]) =>
		stage.evaluate(async (el, all) => {
			// Made-up touches have no pointer that can be captured.
			Element.prototype.setPointerCapture = () => {};
			for (const [type, pointerId, clientX] of all) {
				el.dispatchEvent(
					new PointerEvent(type, {
						pointerId,
						clientX,
						clientY: 200,
						pointerType: "touch",
						bubbles: true,
					}),
				);
				await new Promise((ok) => requestAnimationFrame(ok));
			}
		}, steps);
	return { viewer, stage, touch };
}

test("image viewer keeps its zoom when one finger leaves", async ({
	page,
	request,
}) => {
	const { stage, touch } = await openViewer(page, request);
	await touch([
		["pointerdown", 1, 100],
		["pointerdown", 2, 200],
		["pointermove", 2, 300],
		["pointerup", 2, 300],
		["pointerup", 1, 100],
	]);
	const image = stage.locator("img");
	await expect(image).toHaveAttribute("style", /scale\(2\)/);
	await touch([
		["pointerdown", 1, 100],
		["pointerdown", 2, 200],
		["pointermove", 2, 300],
		["pointerup", 2, 300],
		["pointermove", 1, 110],
	]);
	await expect(image).toHaveAttribute(
		"style",
		/translate\(10px(, 0px)?\) scale\(4\)/,
	);
});

test("image viewer does not jump when a third finger touches it", async ({
	page,
	request,
}) => {
	const { stage, touch } = await openViewer(page, request);
	await touch([
		["pointerdown", 1, 100],
		["pointerdown", 2, 200],
		["pointermove", 2, 300],
		["pointerdown", 3, 400],
		["pointermove", 3, 450],
		["pointerup", 3, 450],
		["pointermove", 2, 350],
	]);
	await expect(stage.locator("img")).toHaveAttribute(
		"style",
		/translate\(0(px)?(, 0px)?\) scale\(2\.5\)/,
	);
});

test("image viewer stays open when the system cancels a touch", async ({
	page,
	request,
}) => {
	const { viewer, touch } = await openViewer(page, request);
	await touch([
		["pointerdown", 1, 100],
		["pointercancel", 1, 100],
	]);
	await page.waitForTimeout(300);
	await expect(viewer).toBeVisible();
});
