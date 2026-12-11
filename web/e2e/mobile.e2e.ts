import type { Page } from "@playwright/test";
import { expectCleanCopy } from "./copy.ts";
import {
	addAuthenticator,
	agentId,
	expect,
	localhostBase,
	ready,
	resetPasskeys,
	test,
} from "./fixtures.ts";

const node = (page: Page, id: string) =>
	page.locator(`[data-tree-node="${id}"]`);

async function openSession(page: Page) {
	await ready(page);
	await node(page, "m:studio/p:apparish").locator("ion-item").click();
	await page
		.locator("[data-tree-node] ion-item[data-agent]", {
			hasText: "codex@apparish",
		})
		.first()
		.click();
	await expect(page.locator(".p-nav-title h1")).toHaveText(
		/^codex@apparish(-\d+)?$/,
	);
}

test.describe("mobile", () => {
	test("home paginates machines, expands groups in place, and renders clean copy", async ({
		page,
	}) => {
		await page.addInitScript(() =>
			localStorage.setItem("pulsar.sort", '"name"'),
		);
		const cursors = new Set<string>();
		await page.route(/\/api\/v1\/tree\?/, (r) => {
			const u = new URL(r.request().url());
			if (u.searchParams.get("group") && !u.searchParams.get("parent")) {
				const cursor = u.searchParams.get("cursor");
				if (cursor) cursors.add(cursor);
				u.searchParams.set("limit", "40");
			}
			return r.continue({ url: u.toString() });
		});
		await ready(page);
		await expectCleanCopy(page, "Home", "ion-app");
		const content = page.locator("ion-content").first();
		await expect
			.poll(async () => {
				await content.evaluate((el) =>
					(
						el as HTMLElement & { scrollToBottom(ms: number): Promise<void> }
					).scrollToBottom(0),
				);
				return page.getByTestId("pool-footer").textContent();
			})
			.toMatch(/^\S+ agents on 200 machines$/);
		expect(cursors.size).toBeGreaterThan(0);

		const studio = node(page, "m:studio");
		await expect(studio).toHaveAttribute("data-expanded", "true");
		const apparish = node(page, "m:studio/p:apparish");
		await apparish.locator("ion-item").click();
		await expect(apparish).toHaveAttribute("data-expanded", "true");
		await expect(
			page.locator("[data-tree-node] ion-item[data-agent]", {
				hasText: "apparish-auth",
			}),
		).toBeVisible();
	});

	test("long-press machine opens group composer and session menu opens PR out", async ({
		page,
	}) => {
		await ready(page);
		await node(page, "m:studio")
			.locator("ion-item")
			.dispatchEvent("contextmenu");
		await page
			.getByRole("button", { name: "Message Everyone on studio" })
			.click();
		const sheet = page.locator("ion-modal");
		await expect(sheet.locator("h1")).toHaveText("Everyone on studio");
		await expect(sheet.locator(".selector-line")).toHaveText("machine=studio");
		await page.goBack();
		await expect(sheet).toHaveCount(0);

		await openSession(page);
		const before = await page.locator(".transcript").textContent();
		await expect
			.poll(
				async () =>
					(await page.locator(".transcript").textContent()) !== before,
				{ timeout: 10_000 },
			)
			.toBe(true);
		await page.evaluate(() => {
			const w = window as unknown as { __opened: unknown[] };
			w.__opened = [];
			window.open = (...args: unknown[]) => {
				w.__opened.push(args);
				return null;
			};
		});
		await page.getByRole("button", { name: "More" }).last().click();
		await page
			.getByRole("menuitem", { name: "Open Pull Request #1402" })
			.click();
		expect(
			await page.evaluate(
				() => (window as unknown as { __opened: unknown[] }).__opened,
			),
		).toEqual([
			[
				"https://github.com/acme/apparish/pull/1402",
				"_blank",
				"noopener,noreferrer",
			],
		]);
		await page.getByRole("button", { name: "Back" }).last().click();
		await expect(page).not.toHaveURL(/#\/a\//);
	});

	test("Prove Human approves inline request and persists in Settings", async ({
		page,
		context,
		request,
	}) => {
		await resetPasskeys(request);
		await addAuthenticator(page, context);
		const id = await agentId(request, "name=apparish-auth");
		await page.goto(`${localhostBase()}/#/approval/${encodeURIComponent(id)}`);
		const card = page.locator(".prompt-inline .approval-card");
		await expect(
			card.locator(".mk-ctl", { hasText: "<U+202E>" }),
		).toBeVisible();
		await card
			.getByRole("button", { name: /^Allow once( · Face ID)?$/ })
			.click();
		const prove = page.getByRole("dialog", { name: "Prove Human" });
		await expect(prove).toContainText("To answer this prompt");
		await expectCleanCopy(page, "Prove Human (approve)", ".prove-sheet");
		await prove.getByRole("button", { name: /^Prove with/ }).click();
		await expect(prove).toHaveCount(0);
		await expect(page.locator(".prompt-outcome")).toContainText(
			/Allowed once by You · passkey session on .+ · \d/,
		);
		await page.goto(`${localhostBase()}/#/settings`);
		await expect(
			page.getByRole("button", { name: /^Prove Human: Proven as You/ }),
		).toBeVisible();
	});

	test("broadcast with a full-screen facet picker", async ({ page }) => {
		await ready(page);
		await page.getByRole("button", { name: "Broadcast…" }).click();
		await expect(page.getByTestId("match-count")).toHaveText(/^3,\d{3} agents/);
		await page.getByRole("button", { name: "Narrow it down" }).click();
		await page.locator('.bc-facet[aria-label="machine facet"] .link').click();
		const picker = page.getByRole("dialog", { name: "Choose machine" });
		await picker.getByLabel("Search machine").fill("studio");
		await picker.locator(".picker-row", { hasText: "studio" }).first().click();
		await page.goBack();
		await expect(picker).toHaveCount(0);
		await expect(page.getByTestId("match-count")).toHaveText(
			"43 agents on 1 machine",
		);
		await expect(page.locator(".bc-sentence")).toContainText("on studio");
	});
});
