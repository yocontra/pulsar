import type { Page } from "@playwright/test";
import { agentId, expect, ready, test } from "./fixtures.ts";
import { untitledIconControls, untitledRelativeTimes } from "./ui-audit.ts";

const session = async (page: Page, id: string) => {
	await page.goto(`/#/a/${encodeURIComponent(id)}`);
	await page.locator(".transcript .ev:visible").first().waitFor();
};

const SCREENS: [string, (page: Page, id: string) => Promise<void>][] = [
	["home tree", async (p) => ready(p)],
	["agent page header and composer", session],
	[
		"changes panel",
		async (p, id) => {
			await session(p, id);
			await p.getByRole("button", { name: /^Changes/ }).click();
			await p
				.getByRole("complementary", { name: "Changes" })
				.locator(".cv-file")
				.first()
				.waitFor();
		},
	],
	[
		"usage",
		async (p) => {
			await ready(p);
			await p
				.locator(".d-brand")
				.getByRole("button", { name: "Usage" })
				.click();
			await p.getByTestId("usage-total").waitFor();
		},
	],
	[
		"settings",
		async (p) => {
			await ready(p);
			await p.getByRole("button", { name: "Settings" }).first().click();
			await p.getByRole("radiogroup", { name: "Appearance" }).waitFor();
		},
	],
	[
		"palette",
		async (p) => {
			await ready(p);
			await p.keyboard.press("ControlOrMeta+k");
			await p.getByRole("dialog").first().waitFor();
		},
	],
	[
		"needs you",
		async (p) => {
			await p.goto("/#/needs");
			await p.locator(".d-main").first().waitFor();
		},
	],
	[
		"broadcast",
		async (p) => {
			await ready(p);
			await p.keyboard.press("ControlOrMeta+Shift+b");
			await p.getByTestId("match-count").waitFor();
		},
	],
];

test.describe("hover titles", () => {
	for (const [name, open] of SCREENS)
		test(`${name}: icon-only controls and relative times have titles`, async ({
			page,
			request,
		}) => {
			await open(page, await agentId(request, "name=apparish-auth"));
			await page.waitForTimeout(300);
			expect
				.soft(await untitledIconControls(page), `${name}: icon-only controls`)
				.toEqual([]);
			expect
				.soft(await untitledRelativeTimes(page), `${name}: relative times`)
				.toEqual([]);
		});
});
