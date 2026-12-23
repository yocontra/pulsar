import { expectCleanCopy } from "./copy.ts";
import { expect, ready, test } from "./fixtures.ts";

test("mobile home paginates machines, opens group composer, and opens PR out", async ({
	page,
}) => {
	const cursors = new Set<string>();
	await page.route(/\/api\/v1\/(?:tree|bootstrap)\?/, (r) => {
		const u = new URL(r.request().url());
		if (u.searchParams.get("group") && !u.searchParams.get("parent")) {
			const c = u.searchParams.get("cursor");
			if (c) cursors.add(c);
			u.searchParams.set("limit", "40");
			// Home always sorts by recent activity, which the live mock changes
			// several times a second; offset pages need an order that holds
			// still, from the preloaded first page (bootstrap) on.
			u.searchParams.set("sort", "name");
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

	await page.locator('[data-tree-node="m:studio/p:apparish"] ion-item').click();
	await expect(
		page.locator("[data-tree-node] ion-item[data-agent]", {
			hasText: "apparish-auth",
		}),
	).toBeVisible();
	await page
		.locator('[data-tree-node="m:studio"] ion-item')
		.dispatchEvent("contextmenu");
	await page
		.getByRole("button", { name: "Message everyone on studio" })
		.click();
	await expect(page.locator("ion-modal h1")).toHaveText("Everyone on studio");
	await page.goBack();

	await page
		.locator("[data-tree-node] ion-item[data-agent]", {
			hasText: "apparish-auth",
		})
		.first()
		.click();
	const before = await page.locator(".transcript").textContent();
	await expect
		.poll(
			async () => (await page.locator(".transcript").textContent()) !== before,
			{
				timeout: 10_000,
			},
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
	await page.getByRole("menuitem", { name: "Project…" }).click();
	await page.getByRole("menuitem", { name: "Open pull request #1402" }).click();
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
});
