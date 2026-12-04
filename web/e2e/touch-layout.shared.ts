import { agentId, expect, test } from "./fixtures.ts";

type Viewport = { width: number; height: number };

export function touchLayoutTests(
	narrow: Viewport,
	wide: Viewport,
	startsWide: boolean,
) {
	test("resizing keeps the open conversation, unsent draft and back history", async ({
		page,
		request,
	}) => {
		const id = await agentId(request, "name=apparish-auth");
		const path = `/#/a/${encodeURIComponent(id)}`;
		await page.setViewportSize(startsWide ? wide : narrow);
		await page.goto(path);
		const composer = page.getByRole("textbox", {
			name: "Message",
			exact: true,
		});
		const workspace = page.getByRole("complementary", { name: "Workspace" });
		const nav = workspace.getByRole("navigation", { name: "Main navigation" });
		const tree = workspace.getByRole("tree", { name: "Machines" });
		const draft = "Check the billing session before sending my answer.";
		await composer.fill(draft);
		const stack = await page.locator("ion-nav").elementHandle();
		const sizes = startsWide ? [wide, narrow, wide] : [narrow, wide, narrow];
		for (const size of sizes) {
			await page.setViewportSize(size);
			if (size === wide) {
				await expect(
					nav.getByRole("link", { name: "Agents", exact: true }),
				).toBeInViewport();
				await expect(tree).toBeInViewport();
				await expect
					.poll(async () => {
						const [list, field] = await Promise.all([
							workspace.boundingBox(),
							composer.boundingBox(),
						]);
						return !!list && !!field && list.x + list.width <= field.x + 1;
					})
					.toBe(true);
			} else {
				await expect(workspace).toBeHidden();
				await expect(page.getByTestId("tabbar")).not.toBeInViewport();
			}
			await expect(composer).toBeInViewport();
			await expect(composer).toHaveValue(draft);
			await expect(page).toHaveURL(path);
			expect(await stack?.evaluate((el) => el.isConnected)).toBe(true);
		}
		await page.goBack();
		await expect(page).toHaveURL(/#\/$/);
		const rootNav = startsWide ? nav : page.getByTestId("tabbar");
		await expect(rootNav.getByTestId("tab-agents")).toHaveAttribute(
			"aria-current",
			"page",
		);
		await rootNav.getByTestId("tab-settings").tap();
		await expect(page).toHaveURL(/#\/settings$/);
	});

	test("expanding a permission request shows its queue beside the same unanswered prompt", async ({
		page,
		request,
	}) => {
		const id = await agentId(request, "name=apparish-auth");
		await page.setViewportSize(narrow);
		const path = `/#/approval/${encodeURIComponent(id)}`;
		await page.goto(path);
		const allow = page.getByRole("button", { name: /^Allow once/ });
		await expect(allow).toBeVisible();
		const queue = page
			.getByRole("complementary", { name: "Workspace" })
			.getByLabel("Pending requests");
		await page.setViewportSize(wide);
		await expect(queue).toBeInViewport();
		await expect(
			queue.getByRole("button", { name: /apparish-auth/ }),
		).toHaveAttribute("aria-current", "page");
		await expect(allow).toBeVisible();
		await page.setViewportSize(narrow);
		await expect(queue).toBeHidden();
		await expect(allow).toBeVisible();
		await expect(page).toHaveURL(path);
	});
}
