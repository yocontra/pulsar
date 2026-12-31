import type { Browser } from "@e2e-dev/web";
import type { APIRequest, Locator, Screen } from "e2e";
import { agentId, expect, ready, test } from "./fixtures.ts";
import { apiGet, restoreMock } from "./helpers.ts";

type Way = "x" | "backdrop" | "escape";
type Modal = {
	name: string;
	ways?: Way[];
	open: (b: Browser, s: Screen, r: APIRequest) => Promise<Locator>;
};

const dialog = (s: Screen, name: string) => s.getByRole("dialog", { name });

const MODALS: Modal[] = [
	{
		name: "palette",
		open: async (b, s) => {
			await ready(b);
			await b.keyboard.press("ControlOrMeta+k");
			return dialog(s, "Search");
		},
	},
	{
		name: "settings",
		ways: ["x", "backdrop", "escape"],
		open: async (b, s) => {
			await ready(b);
			await s.getByRole("button", { name: "Settings" }).first().click();
			return dialog(s, "Settings");
		},
	},
	{
		name: "broadcast",
		open: async (b, s) => {
			await ready(b);
			await b.goto("/#/broadcast?s=*");
			return dialog(s, "Broadcast");
		},
	},
	{
		name: "confirm stop",
		open: async (b, s, r) => {
			const { items } = await apiGet<{
				items: { id: string; canStop: boolean }[];
			}>(r, "/api/v1/agents?selector=status%3Dbusy&limit=100");
			await b.goto(
				`/#/a/${encodeURIComponent(items.find((a) => a.canStop)!.id)}`,
			);
			await s.getByRole("button", { name: "Stop" }).click();
			return s.getByRole("alertdialog", { name: "Confirm stop" });
		},
	},
	{
		name: "image viewer",
		ways: ["x", "backdrop"],
		open: async (b, _s, r) => {
			await b.goto(
				`/#/a/${encodeURIComponent(await agentId(r, "fixture=blocks"))}`,
			);
			const el = b.locator(".ds-conv .ds-thumb").first();
			await el.scrollIntoView();
			await el.click();
			return b.locator(".ds-lightbox");
		},
	},
];

test.afterEach(({ request }) => restoreMock(request));

test("modals have one Close button and dismiss via X, backdrop, or Escape", async ({
	browser,
	screen,
	request,
}) => {
	for (const m of MODALS) {
		for (const way of m.ways ?? ["escape"]) {
			const box = await m.open(browser, screen, request);
			await expect(box).toBeVisible();
			await expect(
				box.getByRole("button", { name: /^(Done|Close)$/ }),
			).toHaveCount(1);
			if (way === "x") await box.getByRole("button", { name: "Close" }).click();
			else if (way === "escape") await browser.keyboard.press("Escape");
			else {
				await browser.mouse.move(6, 6);
				await browser.mouse.down();
				await browser.mouse.up();
			}
			await expect(box, `${m.name} (${way})`).toHaveCount(0);
		}
	}
});

test("focus returns after Escape and send-in-flight blocks dismiss", async ({
	browser,
	screen,
}) => {
	await ready(browser);
	const opener = screen.getByRole("button", { name: "Settings" }).first();
	await opener.focus();
	await opener.press("Enter");
	await expect(dialog(screen, "Settings")).toBeVisible();
	await browser.keyboard.press("Escape");
	await expect(opener).toBeFocused();

	const held = Promise.withResolvers<void>();
	await browser.route("**/api/v1/send", async (r) => {
		if (!JSON.parse(r.request.postData ?? "{}")?.dryRun) await held.promise;
		await r.continue();
	});
	try {
		await ready(browser);
		await browser.goto(
			`/#/broadcast?s=${encodeURIComponent("name=apparish-auth")}`,
		);
		const box = dialog(screen, "Broadcast");
		await screen.getByLabel("Message to agents").fill("rebase on main");
		await screen.getByRole("button", { name: /^Send to 1/ }).click();
		await expect(box.getByRole("button", { name: "Close" })).toBeDisabled();
		await browser.keyboard.press("Escape");
		await expect(box).toBeVisible();
		held.resolve();
		await expect(
			screen.getByRole("dialog", { name: "Message results" }),
		).toBeVisible();
	} finally {
		held.resolve();
	}
});

async function openViewer(
	browser: Browser,
	screen: Screen,
	request: APIRequest,
) {
	const viewer = await MODALS.find((m) => m.name === "image viewer")!.open(
		browser,
		screen,
		request,
	);
	await expect(viewer).toBeVisible();
	const touch = (steps: [type: string, id: number, x: number][]) =>
		browser.evaluate(async (all) => {
			const el = document.querySelector(".ds-lightbox-stage")!;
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
			return null;
		}, steps);
	return { viewer, touch };
}

test("image viewer keeps its zoom when one finger leaves", async ({
	browser,
	screen,
	request,
}) => {
	const { touch } = await openViewer(browser, screen, request);
	await touch([
		["pointerdown", 1, 100],
		["pointerdown", 2, 200],
		["pointermove", 2, 300],
		["pointerup", 2, 300],
		["pointerup", 1, 100],
	]);
	const image = browser.locator(".ds-lightbox-stage img");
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
	browser,
	screen,
	request,
}) => {
	const { touch } = await openViewer(browser, screen, request);
	await touch([
		["pointerdown", 1, 100],
		["pointerdown", 2, 200],
		["pointermove", 2, 300],
		["pointerdown", 3, 400],
		["pointermove", 3, 450],
		["pointerup", 3, 450],
		["pointermove", 2, 350],
	]);
	await expect(browser.locator(".ds-lightbox-stage img")).toHaveAttribute(
		"style",
		/translate\(0(px)?(, 0px)?\) scale\(2\.5\)/,
	);
});

test("image viewer stays open when the system cancels a touch", async ({
	browser,
	screen,
	request,
}) => {
	const { viewer, touch } = await openViewer(browser, screen, request);
	await touch([
		["pointerdown", 1, 100],
		["pointercancel", 1, 100],
	]);
	await expect(viewer).toBeVisible();
});
