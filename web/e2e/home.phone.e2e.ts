import type { Page } from "@playwright/test";
import { agentId, expect, ready, test } from "./fixtures.ts";

async function expectSharpHeader(page: Page) {
	const header = page.locator("ion-header.p-bar:visible").last();
	await expect(header).toBeVisible();
	await expect(header).not.toHaveClass(/header-translucent/);
	const filters = await header.evaluate((el) =>
		[el, ...el.querySelectorAll("*")]
			.map((node) => {
				const s = getComputedStyle(node);
				return (
					s.getPropertyValue("backdrop-filter") ||
					s.getPropertyValue("-webkit-backdrop-filter")
				);
			})
			.filter((v) => v && v !== "none"),
	);
	expect(filters).toEqual([]);
}

test.describe("agents tab", () => {
	test("New agent button, sharp header, and search/summary toggles", async ({
		page,
	}, info) => {
		await ready(page);
		const md = info.project.name === "android";
		const add = page.getByRole("button", { name: "New agent" });
		await expect(add).toBeVisible();
		expect(
			await add.evaluate(
				(el) =>
					!!((el.getRootNode() as ShadowRoot).host ?? el).closest("ion-header"),
			),
		).toBe(!md);
		await expectSharpHeader(page);
		const group = page.locator(".is-summary .p-cell");
		const sum = group.getByTestId("needs-summary");
		const catchUp = group.getByRole("button", { name: "Catch up" });
		await expect(sum).toBeVisible();
		await expect(catchUp).toBeVisible();

		const field = page.getByLabel("Search agents and messages");
		await expect(page.locator(".p-home-search .k-searchbar input")).toHaveId(
			"p-home-q",
		);
		await field.fill("apparish");
		await expect(sum).toHaveCount(0);
		await expect(
			page.locator('[data-node="m:studio/p:apparish"]'),
		).toBeVisible();
		await field.fill("");
		await expect(sum).toBeVisible();
		await expect(page.getByTestId("pool-footer")).toContainText(/machines?$/);

		await catchUp.click();
		await expect(page).toHaveURL(/#\/catch-up$/);
		await page.goBack();
		await sum.click();
		await expect(page).toHaveURL(/#\/needs$/);
	});

	test("a message to agents by id lists them with count footer", async ({
		page,
		request,
	}) => {
		const a = await agentId(request, "name=apparish-auth");
		const b = await agentId(request, "name=codex@apparish");
		await ready(page);
		await page.evaluate(
			(ids) => {
				location.hash = `#/ids?ids=${ids.map(encodeURIComponent).join(",")}`;
			},
			[a, b],
		);
		await expect(
			page.locator("ion-nav > .ion-page:last-child ion-title").first(),
		).toHaveText("2 Agents");
		const list = page.getByRole("region", { name: "Agents" });
		await expect(list.locator(".p-ids-row")).toHaveCount(2);
		await expect(page.getByTestId("ids-footer")).toHaveText("2 agents");
		await list.locator(".p-ids-row").first().click();
		await expect(page).toHaveURL(/#\/a\//);
	});

	test("lazy Ionic ripple works before chunk loads and IonNav keeps transition fn", async ({
		page,
	}) => {
		await page.route(/\/ionic-lazy\./, () => new Promise(() => {}));
		await page.goto("/");
		await expect(page.locator('[data-node="m:studio"]')).toBeVisible();
		expect(
			await page.evaluate(() => !!customElements.get("ion-ripple-effect")),
		).toBe(true);
		await page.getByRole("treeitem", { name: /^apparish, project/ }).click();
		await expect(
			page.getByRole("treeitem", { name: /^apparish, project.*expanded/ }),
		).toBeVisible();
		await page.unroute(/\/ionic-lazy\./);
		await expect
			.poll(() =>
				page.evaluate(
					() =>
						typeof (
							document.querySelector("ion-nav") as {
								animation?: unknown;
							} | null
						)?.animation,
				),
			)
			.toBe("function");
	});
});
