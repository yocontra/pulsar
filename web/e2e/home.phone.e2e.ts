import type { Request } from "@playwright/test";
import { agentId, expect, ready, test } from "./fixtures.ts";

test("phone home chrome, search/summary toggles, ids list, and lazy Ionic ripple work", async ({
	page,
	request,
}, info) => {
	const scripts = new Set<Request>();
	let lastScript = 0;
	page.on("request", (r) => {
		if (r.resourceType() === "script") scripts.add(r);
	});
	for (const end of ["requestfinished", "requestfailed"] as const)
		page.on(end as "requestfinished", (r) => {
			if (scripts.delete(r)) lastScript = Date.now();
		});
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

	const sum = page.getByRole("navigation", { name: "Agent actions" });
	const field = page.getByLabel("Search agents and messages");
	await expect(page.locator(".p-home-search .k-searchbar input")).toHaveId(
		"p-home-q",
	);
	await field.fill("apparish");
	await expect(sum).toHaveCount(0);
	await expect(page.locator('[data-node="m:studio/p:apparish"]')).toBeVisible();
	await field.fill("");
	await expect(sum).toBeVisible();
	await expect(page.getByTestId("pool-footer")).toContainText(/machines?$/);

	await page.getByTestId("tab-needs").click();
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
	// The placeholder rows have the same class, but only a loaded row is a button.
	await list.locator(".p-ids-row button").first().click();
	await expect(page).toHaveURL(/#\/a\//);
	await expect(page.locator(".transcript")).toBeVisible();
	// WebKit reports an error when a page load stops an import.
	await expect
		.poll(() => scripts.size === 0 && Date.now() - lastScript > 500)
		.toBe(true);

	await page.route(/\/ionic-lazy\./, () => new Promise(() => {}));
	await page.goto("/");
	await expect(page.locator('[data-node="m:studio"]')).toBeVisible();
	expect(
		await page.evaluate(() => !!customElements.get("ion-ripple-effect")),
	).toBe(true);
	// ion-item must keep the role from its first render, without a second one.
	await expect(page.locator('[data-node="m:studio/p:apparish"]')).toHaveRole(
		"treeitem",
	);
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

test("search starts at the first result and clearing it restores the list", async ({
	page,
}) => {
	await ready(page);
	const home = page.locator("ion-content.p-home");
	const top = () =>
		home.evaluate(
			async (el) =>
				(
					await (
						el as unknown as { getScrollElement(): Promise<HTMLElement> }
					).getScrollElement()
				).scrollTop,
		);
	await home.evaluate(async (el) => {
		(
			await (
				el as unknown as { getScrollElement(): Promise<HTMLElement> }
			).getScrollElement()
		).scrollTop = 460;
	});
	await expect.poll(top).toBe(460);
	const search = page.getByLabel("Search agents and messages");
	await search.fill("apparish");
	await expect(page.getByTestId("needs-summary")).toHaveCount(0);
	await expect.poll(top).toBeLessThanOrEqual(1);
	await search.press("Enter");
	await expect(search).not.toBeFocused();
	await page.getByRole("button", { name: "Clear search" }).click();
	await expect(search).toBeFocused();
	await expect.poll(top).toBe(460);
	await search.fill("apparish");
	await search.press("Escape");
	await expect(search).toHaveValue("");
});

test("every tree row keeps its treeitem role on each load", async ({
	page,
}) => {
	for (let load = 0; load < 4; load++) {
		await ready(page);
		await expect(page.locator('[data-node="m:studio"]')).toBeVisible();
		await expect
			.poll(() =>
				page.evaluate(
					() =>
						document.querySelectorAll(
							'[role="tree"] ion-item[data-node]:not([role="treeitem"])',
						).length,
				),
			)
			.toBe(0);
	}
});
