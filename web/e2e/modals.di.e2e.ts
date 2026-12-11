import type { APIRequestContext, Locator, Page } from "@playwright/test";
import { agentId, expect, ready, test } from "./fixtures.ts";
import { apiGet, isPhone, restoreMock } from "./helpers.ts";

type Way = "x" | "backdrop" | "escape";
type Modal = {
	name: string;
	platform?: "desktop" | "phone";
	ways?: Way[];
	open: (page: Page, request: APIRequestContext) => Promise<Locator>;
};

const dialog = (page: Page, name: string) =>
	page.getByRole("dialog", { name, exact: true });
const home = async (page: Page) => {
	if (page.url().startsWith("http"))
		await page.evaluate(() => (location.hash = "#/"));
	else await ready(page);
	await expect(page.locator('[data-node="m:studio"]')).toBeVisible();
};
const sheet = async (page: Page) => {
	const m = page.locator("ion-modal.show-modal");
	await expect(m).toHaveCount(1);
	await page.waitForTimeout(400);
	return m;
};
const desk = (
	name: string,
	title: string,
	trigger: (p: Page) => Promise<void>,
	ways?: Way[],
): Modal => ({
	name,
	platform: "desktop",
	ways,
	open: async (page) => {
		await ready(page);
		await trigger(page);
		const d = dialog(page, title);
		await expect(d).toBeVisible();
		return d;
	},
});
const blocksThumb = async (
	page: Page,
	request: APIRequestContext,
	sel: string,
) => {
	await page.goto(
		`/#/a/${encodeURIComponent(await agentId(request, "fixture=blocks"))}`,
	);
	const el = page.locator(".ds-conv").first().locator(sel).first();
	await el.scrollIntoViewIfNeeded();
	await (isPhone() ? el.tap() : el.click());
};

const MODALS: Modal[] = [
	desk("palette", "Search the pool", (p) =>
		p.keyboard.press("ControlOrMeta+k"),
	),
	desk(
		"settings",
		"Settings",
		(p) => p.getByRole("button", { name: "Settings" }).first().click(),
		["x", "backdrop", "escape"],
	),
	desk("open on phone (QR)", "Open on phone", (p) =>
		p.getByRole("button", { name: /phone/i }).first().click(),
	),
	{
		name: "broadcast",
		open: async (p) => {
			await home(p);
			if (isPhone()) {
				await p.getByRole("button", { name: "Broadcast…" }).tap();
				return sheet(p);
			}
			await p.goto("/#/broadcast?s=*");
			return dialog(p, "Broadcast");
		},
	},
	{
		name: "confirm stop",
		platform: "desktop",
		open: async (p, request) => {
			const { items } = await apiGet<{
				items: { id: string; canStop: boolean }[];
			}>(request, "/api/v1/agents?selector=status%3Dbusy&limit=100");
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
			await home(p);
			await p.goto("/#/n/m%3Astudio");
			await p.locator("ion-modal h1").waitFor();
			return sheet(p);
		},
	},
	{
		name: "prove human",
		open: async (p) => {
			if (isPhone()) {
				await home(p);
				await p.getByTestId("tab-settings").tap();
				await p.getByRole("button", { name: /^Prove Human/ }).tap();
				return p.locator(".prove-backdrop");
			}
			await ready(p);
			await p.getByRole("button", { name: /^Prove Human/ }).click();
			return dialog(p, "Prove Human");
		},
	},
	{
		name: "image viewer",
		ways: ["x", "backdrop"],
		open: async (p, r) => {
			await blocksThumb(p, r, ".ds-thumb");
			return p.locator(".ds-lightbox");
		},
	},
	{
		name: "PDF viewer",
		open: async (p, r) => {
			await blocksThumb(p, r, ".ds-doc");
			return p.locator(".ds-pdf");
		},
	},
];

test.afterEach(({ request }) => restoreMock(request));

test("all modals have one Close button and dismiss via X, backdrop, or Escape", async ({
	page,
	request,
}) => {
	test.setTimeout(90_000);
	const mobile = isPhone();
	for (const m of MODALS) {
		if (
			(m.platform === "desktop" && mobile) ||
			(m.platform === "phone" && !mobile)
		)
			continue;
		const ways: Way[] = m.ways ?? [mobile ? "x" : "escape"];
		for (const way of ways) {
			if (way === "escape" && mobile) continue;
			const box = await m.open(page, request);
			await expect(box).toBeVisible();
			await expect(
				box.getByRole("button", { name: /^(Done|Close)$/ }),
			).toHaveCount(1);
			if (way === "x") {
				const x = box.getByRole("button", { name: "Close", exact: true });
				await expect(x).toHaveCount(1);
				await (mobile ? x.tap() : x.click());
			} else if (way === "escape") await page.keyboard.press("Escape");
			else {
				const [x, y] = [
					mobile ? Math.round(page.viewportSize()!.width / 2) : 6,
					6,
				];
				await (mobile ? page.touchscreen.tap(x, y) : page.mouse.click(x, y));
			}
			await expect(box, `${m.name} closed by ${way}`).toHaveCount(0);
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
	await home(page);
	await page.goto(`/#/broadcast?s=${encodeURIComponent("name=apparish-auth")}`);
	const box = mobile ? await sheet(page) : dialog(page, "Broadcast");
	await page.getByLabel("Broadcast message").fill("rebase on main");
	await page.getByRole("button", { name: /^Send to 1/ }).click();
	await expect(
		box.getByRole("button", { name: "Close", exact: true }),
	).toBeDisabled();
	await page.keyboard.press("Escape");
	await expect(box).toBeVisible();
	release();
	await expect(
		(mobile ? box : page).getByRole("dialog", { name: "Broadcast results" }),
	).toBeVisible();
});
