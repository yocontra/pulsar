import type { APIRequestContext, Locator, Page } from "@playwright/test";
import { agentId, expect, ready, test } from "./fixtures.ts";
import { apiGet, isPhone, restoreMock } from "./helpers.ts";

type Way = "x" | "backdrop" | "escape";
type Modal = {
	name: string;
	platform?: "desktop" | "phone";
	open: (page: Page, request: APIRequestContext) => Promise<Locator>;
	noBackdrop?: boolean;
	after?: (page: Page, way: Way) => Promise<void>;
};

const dialog = (page: Page, name: string) =>
	page.getByRole("dialog", { name, exact: true });

async function openBroadcast(page: Page, selector: string) {
	await ready(page);
	await page.goto(`/#/broadcast?s=${encodeURIComponent(selector)}`);
}

async function sheet(page: Page) {
	const m = page.locator("ion-modal.show-modal");
	await expect(m).toHaveCount(1);
	await page.waitForTimeout(600);
	return m;
}

async function home(page: Page) {
	if (page.url().startsWith("http"))
		await page.evaluate(() => {
			location.hash = "#/";
		});
	else await ready(page);
	await expect(page.locator('[data-node="m:studio"]')).toBeVisible();
}

async function broadcastPhone(page: Page) {
	await home(page);
	await page.getByRole("button", { name: "Broadcast…" }).tap();
	await page.getByTestId("match-count").waitFor();
}

async function hitAt(page: Page, x: number, y: number): Promise<string> {
	return page.evaluate(
		([x, y]) => {
			let el = document.elementFromPoint(x, y);
			while (el?.shadowRoot) {
				const inner = el.shadowRoot.elementFromPoint(x, y);
				if (!inner || inner === el) break;
				el = inner;
			}
			if (!el) return "";
			const card = el.shadowRoot?.querySelector(".modal-wrapper");
			if (card) {
				const r = card.getBoundingClientRect();
				return x >= r.left && x <= r.right && y >= r.top && y <= r.bottom
					? "ion-modal card"
					: "ion-backdrop";
			}
			return `${el.tagName.toLowerCase()} ${typeof el.className === "string" ? el.className : ""}`;
		},
		[x, y] as const,
	);
}

async function closeBy(page: Page, box: Locator, way: Way, mobile: boolean) {
	if (way === "x") {
		const x = box.getByRole("button", { name: "Close", exact: true });
		await expect(x, "exactly one close X").toHaveCount(1);
		await expect(x).toBeVisible();
		await expect(x).toBeEnabled();
		if (mobile) {
			const hit = await x.evaluate((el) => {
				const a = getComputedStyle(el, "::after");
				const r = el.getBoundingClientRect();
				return Math.min(
					r.width - 2 * Number.parseFloat(a.left),
					r.height - 2 * Number.parseFloat(a.top),
				);
			});
			expect(hit, "X hit area").toBeGreaterThanOrEqual(44);
			await x.tap();
		} else await x.click();
	} else if (way === "escape") {
		await page.keyboard.press("Escape");
	} else {
		const [x, y] = [mobile ? Math.round(page.viewportSize()!.width / 2) : 6, 6];
		expect(await hitAt(page, x, y), "the point is backdrop").toMatch(
			/ion-backdrop|prove-backdrop|prove-overlay|d-overlay|ds-lightbox-overlay|ds-lightbox-stage/,
		);
		if (mobile) await page.touchscreen.tap(x, y);
		else await page.mouse.click(x, y);
	}
	await expect(box, `closed by ${way}`).toHaveCount(0);
}

const blocksThumb = async (
	page: Page,
	request: APIRequestContext,
	sel: string,
) => {
	const id = await agentId(request, "fixture=blocks");
	await page.goto(`/#/a/${encodeURIComponent(id)}`);
	const conv = page.locator(".ds-conv").first();
	await expect(conv).toBeVisible();
	const el = conv.locator(sel).first();
	await el.scrollIntoViewIfNeeded();
	if (isPhone()) await el.tap();
	else await el.click();
};

const desk = (
	name: string,
	title: string,
	trigger: (page: Page) => Promise<void>,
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
	desk("keyboard shortcuts", "Keyboard shortcuts", (p) =>
		p.keyboard.press("?"),
	),
	{
		name: "broadcast builder",
		platform: "desktop",
		open: async (page) => {
			await openBroadcast(page, "*");
			await page.getByTestId("match-count").waitFor();
			await page.getByLabel("Broadcast message").fill("rebase on main");
			return dialog(page, "Broadcast");
		},
	},
	{
		name: "broadcast sheet",
		platform: "phone",
		open: async (page) => {
			await broadcastPhone(page);
			return sheet(page);
		},
	},
	{
		name: "facet picker",
		platform: "phone",
		open: async (page) => {
			await broadcastPhone(page);
			await sheet(page);
			await page.getByRole("button", { name: "Narrow it down" }).tap();
			await page
				.getByRole("region", { name: "machine facet" })
				.getByRole("button", { name: /^All/ })
				.tap();
			return dialog(page, "Choose machine");
		},
		after: async (page, way) => {
			if (way === "x") {
				await expect(page.getByTestId("match-count")).toBeVisible();
				return;
			}
			await expect(page.locator("ion-modal")).toHaveCount(0);
			expect(new URL(page.url()).hash).not.toMatch(/^#\/broadcast/);
			await broadcastPhone(page);
			await expect(dialog(page, "Choose machine")).toHaveCount(0);
		},
	},
	{
		name: "broadcast confirm",
		open: async (page) => {
			if (isPhone()) {
				await broadcastPhone(page);
				await sheet(page);
				await page.getByLabel("Broadcast message").fill("main is frozen");
				await page.getByRole("button", { name: /^Send to \d/ }).tap();
				const box = page.getByRole("alertdialog", {
					name: "Confirm broadcast",
				});
				await expect(box).toBeVisible();
				await page.waitForTimeout(400);
				return box;
			}
			await openBroadcast(page, "*");
			await page.getByTestId("match-count").waitFor();
			await page.getByLabel("Broadcast message").fill("rebase on main");
			await page.getByRole("button", { name: /^Send to \d/ }).click();
			return page.getByRole("alertdialog", { name: "Confirm broadcast" });
		},
		after: async (page) => {
			if (isPhone()) {
				await expect(page.getByTestId("match-count")).toBeVisible();
				await expect(page.locator("ion-modal.show-modal")).toHaveCount(1);
			} else await expect(dialog(page, "Broadcast")).toBeVisible();
		},
	},
	{
		name: "broadcast results",
		open: async (page) => {
			if (isPhone()) {
				await home(page);
				await page.goto(
					`/#/broadcast?s=${encodeURIComponent("name=apparish-auth")}`,
				);
				const m = await sheet(page);
				const field = m.getByLabel("Broadcast message");
				const results = m.getByRole("dialog", { name: "Broadcast results" });
				await expect(results.or(field)).toBeVisible();
				if (await results.isVisible()) return m;
				await field.fill("rebase on main");
				await m.getByRole("button", { name: /^Send to 1/ }).tap();
				await expect(results).toBeVisible();
				return m;
			}
			await openBroadcast(page, "project=billing");
			const results = dialog(page, "Broadcast results");
			const compose = dialog(page, "Broadcast");
			await expect(results.or(compose)).toBeVisible();
			if (await results.isVisible()) return results;
			await compose.getByLabel("Broadcast message").fill("rebase on main");
			await compose.getByRole("button", { name: /^Send to \d/ }).click();
			await page
				.getByRole("alertdialog", { name: "Confirm broadcast" })
				.getByRole("button", { name: /^Send to/ })
				.click();
			return results;
		},
	},
	{
		name: "confirm stop",
		platform: "desktop",
		open: async (page, request) => {
			const { items } = await apiGet<{
				items: { id: string; canStop: boolean }[];
			}>(request, "/api/v1/agents?selector=status%3Dbusy&limit=100");
			const busy = items.find((a) => a.canStop)!;
			await page.goto(`/#/a/${encodeURIComponent(busy.id)}`);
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
			const m = await sheet(page);
			expect(
				await m.evaluate(
					(el) => !!el.shadowRoot?.querySelector(".modal-handle"),
				),
			).toBe(false);
			return m;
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
			await m.after?.(page, way);
		}
	});

test("keyboard focus returns to Settings after Escape", async ({ page }) => {
	test.skip(isPhone(), "desktop only");
	await ready(page);
	const opener = page.getByRole("button", { name: "Settings" }).first();
	await opener.focus();
	await opener.press("Enter");
	await expect(dialog(page, "Settings")).toBeVisible();
	await page.keyboard.press("Escape");
	await expect(opener).toBeFocused();
});

test("a send in flight: the X, the backdrop and Escape wait for it", async ({
	page,
}) => {
	const mobile = isPhone();
	let release!: () => void;
	const held = new Promise<void>((r) => {
		release = r;
	});
	await page.route("**/api/v1/send", async (route) => {
		if (!route.request().postDataJSON()?.dryRun) await held;
		await route.continue();
	});
	if (mobile) {
		await home(page);
		await page.goto(
			`/#/broadcast?s=${encodeURIComponent("name=apparish-auth")}`,
		);
		const m = await sheet(page);
		await page.getByLabel("Broadcast message").fill("rebase on main");
		await page.getByRole("button", { name: /^Send to 1/ }).tap();
		await expect(
			m.getByRole("button", { name: "Close", exact: true }),
		).toBeDisabled();
		await page.touchscreen.tap(Math.round(page.viewportSize()!.width / 2), 6);
		await page.waitForTimeout(500);
		await expect(m).toBeVisible();
		release();
		await expect(
			m.getByRole("dialog", { name: "Broadcast results" }),
		).toBeVisible();
		return;
	}
	await openBroadcast(page, "name=apparish-auth");
	await page.getByTestId("match-count").waitFor();
	await page.getByLabel("Broadcast message").fill("rebase on main");
	const box = dialog(page, "Broadcast");
	await page.getByRole("button", { name: /^Send to 1/ }).click();
	await expect(
		box.getByRole("button", { name: "Close", exact: true }),
	).toBeDisabled();
	await page.keyboard.press("Escape");
	await page.mouse.click(6, 6);
	await page.waitForTimeout(300);
	await expect(box).toBeVisible();
	release();
	await expect(dialog(page, "Broadcast results")).toBeVisible();
});
