import type { Page } from "@playwright/test";
import { agentId, expect, ready, test } from "./fixtures.ts";
import { isPhone } from "./helpers.ts";

type Fn = (...a: unknown[]) => unknown;
type Hook = Record<
	| "registerSlot"
	| "registerSettingsSection"
	| "registerCommand"
	| "registerPaletteProvider"
	| "registerPage",
	Fn
>;

async function setupHook(page: Page) {
	await page.addInitScript(() => {
		(window as { __pulsarE2E?: object }).__pulsarE2E = {};
	});
	await ready(page);
	await page.evaluate(() => {
		const h = (window as unknown as { __pulsarE2E: Hook }).__pulsarE2E;
		const w = window as unknown as { ran?: string[] };
		w.ran = [];
		h.registerSlot("sidebar.header", {
			id: "e2e",
			component: ({ mobile }: { mobile: boolean }) =>
				`SIDEBAR-SLOT ${mobile ? "phone" : "desktop"}`,
		});
		h.registerSlot("session.header", {
			id: "e2e",
			component: ({ agent }: { agent: { name: string } }) =>
				`SESSION-SLOT ${agent.name}`,
		});
		h.registerSlot("composer.left", {
			id: "e2e",
			component: () => "LEFT-SLOT",
		});
		h.registerSlot("composer.right", {
			id: "e2e",
			component: ({ hasText }: { hasText: boolean }) =>
				`RIGHT-SLOT ${hasText ? "text" : "empty"}`,
		});
		h.registerSettingsSection({
			id: "e2e",
			title: "E2E section",
			desktop: () => "SECTION-DESKTOP",
			phone: () => "SECTION-PHONE",
		});
		h.registerCommand({
			id: "e2e",
			label: "E2E command",
			keywords: ["zebra"],
			run: () => w.ran?.push("command"),
		});
		h.registerPaletteProvider({
			id: "e2e",
			group: "E2E results",
			search: async (q: string) => [
				{ key: "1", label: `Found ${q}`, run: () => w.ran?.push("result") },
			],
		});
		h.registerPage({
			name: "e2e-page",
			desktop: ({ arg }: { arg: string }) => `PAGE-DESKTOP ${arg}`,
			phone: ({ arg }: { arg: string }) => `PAGE-PHONE ${arg}`,
		});
	});
}

test("slots, settings sections and pages render", async ({ page, request }) => {
	const phone = isPhone();
	await setupHook(page);
	await expect(
		phone ? page.locator("ion-header").first() : page.locator(".d-brand"),
	).toContainText(`SIDEBAR-SLOT ${phone ? "phone" : "desktop"}`);

	const id = await agentId(request, "name=apparish-auth");
	await page.evaluate((id) => {
		location.hash = `#/a/${encodeURIComponent(id)}`;
	}, id);
	await expect(
		phone
			? page.locator("ion-header.p-agent-header")
			: page.locator(".d-session-head"),
	).toContainText("SESSION-SLOT apparish-auth");
	const composer = page.locator(".composer").last();
	await expect(composer).toContainText("LEFT-SLOT");
	await expect(composer).toContainText("RIGHT-SLOT empty");
	await composer.locator(".composer-input").fill("hello");
	await expect(composer).toContainText("RIGHT-SLOT text");

	await page.evaluate(() => {
		location.hash = "#/e2e-page/arg-1";
	});
	await expect(
		page.getByText(`PAGE-${phone ? "PHONE" : "DESKTOP"} arg-1`),
	).toBeVisible();

	if (phone) {
		await page.evaluate(() => {
			location.hash = "#/settings";
		});
		await expect(
			page.getByRole("region", { name: "E2E section" }),
		).toContainText("SECTION-PHONE");
	} else {
		await page.getByRole("button", { name: "Settings" }).click();
		await page
			.getByRole("navigation", { name: "Settings sections" })
			.getByRole("button", { name: "E2E section" })
			.click();
		await expect(
			page.locator('section[aria-labelledby="set-x-e2e"]'),
		).toContainText("SECTION-DESKTOP");
	}
});

test("Cmd-K lists registered commands and provider results", async ({
	page,
}) => {
	test.skip(isPhone(), "desktop only");
	await setupHook(page);
	const openSearch = () =>
		page
			.getByRole("navigation", { name: "Main" })
			.getByRole("button", { name: "Search", exact: true })
			.click();
	await openSearch();
	const list = page.getByRole("listbox", { name: "Results" });
	await list.getByRole("option", { name: "E2E command" }).click();
	await openSearch();
	await page.getByRole("combobox", { name: "Search" }).fill("zebra");
	await expect(list.getByRole("option", { name: "E2E command" })).toBeVisible();
	await list.getByRole("option", { name: "Found zebra" }).click();
	expect(await page.evaluate(() => (window as { ran?: string[] }).ran)).toEqual(
		["command", "result"],
	);
});
