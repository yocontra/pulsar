import type { APIRequestContext, Locator, Page } from "@playwright/test";
import { agentId, expect, ready, test } from "./fixtures.ts";
import { apiGet, isPhone, restoreMock } from "./helpers.ts";

type Way = "x" | "backdrop" | "escape";
type Modal = {
	name: string;
	platform?: "desktop" | "phone";
	open: (page: Page, request: APIRequestContext) => Promise<Locator>;
	noBackdrop?: boolean;
};

const dialog = (page: Page, name: string) =>
	page.getByRole("dialog", { name, exact: true });

async function home(page: Page) {
	if (page.url().startsWith("http"))
		await page.evaluate(() => {
			location.hash = "#/";
		});
	else await ready(page);
	await expect(page.locator('[data-node="m:studio"]')).toBeVisible();
}

async function sheet(page: Page) {
	const m = page.locator("ion-modal.show-modal");
	await expect(m).toHaveCount(1);
	await page.waitForTimeout(500);
	return m;
}

async function closeBy(page: Page, box: Locator, way: Way, mobile: boolean) {
	if (way === "x") {
		const x = box.getByRole("button", { name: "Close", exact: true });
		await expect(x).toHaveCount(1);
		if (mobile) await x.tap();
		else await x.click();
	} else if (way === "escape") {
		await page.keyboard.press("Escape");
	} else {
		const [x, y] = [mobile ? Math.round(page.viewportSize()!.width / 2) : 6, 6];
		if (mobile) await page.touchscreen.tap(x, y);
		else await page.mouse.click(x, y);
	}
	await expect(box, `closed by ${way}`).toHaveCount(0);
}

const desk = (
	name: string,
	title: string,
	trigger: (p: Page) => Promise<void>,
): Modal => ({
	name,
	platform: "desktop",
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
	const id = await agentId(request, "fixture=blocks");
	await page.goto(`/#/a/${encodeURIComponent(id)}`);
	const el = page.locator(".ds-conv").first().locator(sel).first();
	await el.scrollIntoViewIfNeeded();
	if (isPhone()) await el.tap();
	else await el.click();
};

const MODALS: Modal[] = [
	desk("palette", "Search the pool", (p) =>
		p.keyboard.press("ControlOrMeta+k"),
	),
	desk("settings", "Settings", (p) =>
		p.getByRole("button", { name: "Settings" }).first().click(),
	),
	desk("open on phone (QR)", "Open on phone", (p) =>
		p.getByRole("button", { name: /phone/i }).first().click(),
	),
	{
		name: "broadcast builder",
		platform: "desktop",
		open: async (page) => {
			await ready(page);
			await page.goto("/#/broadcast?s=*");
			await page.getByTestId("match-count").waitFor();
			return dialog(page, "Broadcast");
		},
	},
	{
		name: "broadcast sheet",
		platform: "phone",
		open: async (page) => {
			await home(page);
			await page.getByRole("button", { name: "Broadcast…" }).tap();
			await page.getByTestId("match-count").waitFor();
			return sheet(page);
		},
	},
	{
		name: "confirm stop",
		platform: "desktop",
		open: async (page, request) => {
			const { items } = await apiGet<{
				items: { id: string; canStop: boolean }[];
			}>(request, "/api/v1/agents?selector=status%3Dbusy&limit=100");
			await page.goto(
				`/#/a/${encodeURIComponent(items.find((a) => a.canStop)!.id)}`,
			);
			await page.getByRole("button", { name: "Stop", exact: true }).click();
			return page.getByRole("alertdialog", { name: "Confirm stop" });
		},
	},
	{
		name: "group sheet",
		platform: "phone",
		open: async (page) => {
			await home(page);
			await page.goto("/#/n/m%3Astudio");
			await page.locator("ion-modal h1").waitFor();
			return sheet(page);
		},
	},
	{
		name: "prove human",
		open: async (page) => {
			if (isPhone()) {
				await home(page);
				await page.getByTestId("tab-settings").tap();
				await page.getByRole("button", { name: /^Prove Human/ }).tap();
				return page.locator(".prove-backdrop");
			}
			await ready(page);
			await page.getByRole("button", { name: /^Prove Human/ }).click();
			return dialog(page, "Prove Human");
		},
	},
	{
		name: "image viewer",
		open: async (page, request) => {
			await blocksThumb(page, request, ".ds-thumb");
			const box = page.locator(".ds-lightbox");
			await expect(box.locator("img")).toBeVisible();
			return box;
		},
	},
	{
		name: "PDF viewer",
		noBackdrop: true,
		open: async (page, request) => {
			await blocksThumb(page, request, ".ds-doc");
			return page.locator(".ds-pdf");
		},
	},
];

test.afterEach(async ({ request }) => {
	await restoreMock(request);
});

for (const m of MODALS)
	test(`${m.name}: one X; close ways work`, async ({ page, request }) => {
		const mobile = isPhone();
		test.skip(
			(m.platform === "desktop" && mobile) ||
				(m.platform === "phone" && !mobile),
			`${m.platform} only`,
		);
		test.setTimeout(60_000);
		for (const way of mobile
			? (["x", "backdrop"] as Way[])
			: (["x", "backdrop", "escape"] as Way[])) {
			if (way === "backdrop" && m.noBackdrop && mobile) continue;
			const box = await m.open(page, request);
			await expect(box).toBeVisible();
			await expect(
				box.getByRole("button", { name: /^(Done|Close)$/ }),
			).toHaveCount(1);
			await closeBy(page, box, way, mobile);
		}
	});

test("keyboard focus returns to Settings after Escape and send-in-flight blocks dismiss", async ({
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
	await page.route("**/api/v1/send", async (route) => {
		if (!route.request().postDataJSON()?.dryRun) await held;
		await route.continue();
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
