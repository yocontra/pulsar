import { agentId, expect, ready, test } from "./fixtures.ts";

test("phone home chrome, search/summary toggles, ids list, and lazy Ionic ripple work", async ({
	page,
	request,
}, info) => {
	await ready(page);
	const add = page.getByRole("button", { name: "New agent" });
	await expect(add).toBeVisible();
	expect(
		await add.evaluate(
			(el) =>
				!!((el.getRootNode() as ShadowRoot).host ?? el).closest("ion-header"),
		),
	).toBe(info.project.name !== "android");

	const header = page.locator("ion-header.p-bar:visible").last();
	await expect(header).not.toHaveClass(/header-translucent/);
	expect(
		await header.evaluate((el) =>
			[el, ...el.querySelectorAll("*")]
				.map((n) => {
					const s = getComputedStyle(n);
					return (
						s.getPropertyValue("backdrop-filter") ||
						s.getPropertyValue("-webkit-backdrop-filter")
					);
				})
				.filter((v) => v && v !== "none"),
		),
	).toEqual([]);

	const group = page.locator(".is-summary .p-cell");
	const [sum, catchUp, field] = [
		group.getByTestId("needs-summary"),
		group.getByRole("button", { name: "Catch up" }),
		page.getByLabel("Search agents and messages"),
	];
	await expect(page.locator(".p-home-search .k-searchbar input")).toHaveId(
		"p-home-q",
	);
	await field.fill("apparish");
	await expect(sum).toHaveCount(0);
	await expect(page.locator('[data-node="m:studio/p:apparish"]')).toBeVisible();
	await field.fill("");
	await expect(sum).toBeVisible();
	await expect(page.getByTestId("pool-footer")).toContainText(/machines?$/);

	await catchUp.click();
	await expect(page).toHaveURL(/#\/catch-up$/);
	await page.goBack();
	await sum.click();
	await expect(page).toHaveURL(/#\/needs$/);

	const ids = [
		await agentId(request, "name=apparish-auth"),
		await agentId(request, "name=codex@apparish"),
	];
	await page.evaluate((list) => {
		location.hash = `#/ids?ids=${list.map(encodeURIComponent).join(",")}`;
	}, ids);
	await expect(
		page.locator("ion-nav > .ion-page:last-child ion-title").first(),
	).toHaveText("2 Agents");
	const list = page.getByRole("region", { name: "Agents" });
	await expect(list.locator(".p-ids-row")).toHaveCount(2);
	await expect(page.getByTestId("ids-footer")).toHaveText("2 agents");
	await list.locator(".p-ids-row").first().click();
	await expect(page).toHaveURL(/#\/a\//);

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
});

test("IonNav sets its animation transition after the lazy module loads", async ({
	page,
	request,
}) => {
	const id = await agentId(request, "name=codex@apparish");
	await page.goto("/");
	await expect(page.locator('[data-node="m:studio"]')).toBeVisible();
	await page.evaluate(
		(h) => {
			location.hash = h;
		},
		`#/a/${encodeURIComponent(id)}`,
	);
	await page.locator(".transcript .ev:visible").first().waitFor();
	await expect
		.poll(() =>
			page.evaluate(
				() =>
					typeof (
						document.querySelector("ion-nav") as { animation?: unknown } | null
					)?.animation,
			),
		)
		.toBe("function");
});
