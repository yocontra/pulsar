import type { Request } from "@playwright/test";
import { agentId, expect, ready, test } from "./fixtures.ts";

test("phone home chrome, search toggle, ids list, and lazy Ionic ripple work", async ({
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

	await page.getByRole("button", { name: "Search agents" }).click();
	const field = page.getByLabel("Search agents and messages");
	await expect(page.locator(".p-home-search .k-searchbar input")).toHaveId(
		"p-home-q",
	);
	await field.fill("apparish");
	await expect(
		page.getByTestId("wall-tile").filter({ hasText: "apparish-auth" }).first(),
	).toBeVisible();
	await field.fill("");
	await expect(page.getByTestId("wall-tile").first()).toBeVisible();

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
		.poll(() => scripts.size === 0 && Date.now() - lastScript > 1_500)
		.toBe(true);

	await page.route(/\/ionic-lazy\./, () => new Promise(() => {}));
	await page.goto("/");
	await expect(page.getByTestId("wall-tile").first()).toBeVisible();
	expect(
		await page.evaluate(() => !!customElements.get("ion-ripple-effect")),
	).toBe(true);
	await page.getByRole("tab", { name: "Projects" }).click();
	await expect(
		page.locator('[data-testid="agent-wall"] section.cw-group').first(),
	).toBeVisible();
});

test("IonNav sets its animation transition after the lazy module loads", async ({
	page,
	request,
}) => {
	const id = await agentId(request, "name=codex@apparish");
	await page.goto("/");
	await expect(page.getByTestId("wall-tile").first()).toBeVisible();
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

test("search filters wall tiles and clearing restores the full list", async ({
	page,
}) => {
	// The plain field takes the keys until the full one loads.
	let load = () => {};
	const held = new Promise<void>((ok) => {
		load = ok;
	});
	await page.route(/\/SearchField\.[^/]*\.js/, async (route) => {
		await held;
		await route.continue();
	});
	await ready(page);
	await page.getByRole("button", { name: "Search agents" }).click();
	const search = page.getByLabel("Search agents and messages");
	await expect(page.locator(".p-search-plain")).toBeVisible();
	await search.fill("apparish");
	await search.press("Enter");
	await expect(search).not.toBeFocused();
	load();
	await expect(page.locator(".p-search-field")).toBeVisible();
	await expect(
		page.getByTestId("wall-tile").filter({ hasText: "apparish-auth" }).first(),
	).toBeVisible();
	await expect(search).not.toBeFocused();
	await page.getByRole("button", { name: "Clear search" }).click();
	await expect(search).toBeFocused();
	await expect(search).toHaveValue("");
	await search.fill("apparish");
	await search.press("Escape");
	await expect(search).toHaveValue("");
});
