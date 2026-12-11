import { devices } from "@playwright/test";
import { agentId, expect, ready, test } from "./fixtures.ts";
import { mockRealtime, restoreMock } from "./helpers.ts";

const permissionTest = test.extend<{ pendingAgentId: string }>({
	pendingAgentId: async ({ request }, use) => {
		const id = await agentId(request, "name=apparish-auth");
		await mockRealtime(request, { action: "needs-you", id });
		try {
			await use(id);
		} finally {
			await restoreMock(request);
		}
	},
});

type Viewport = { width: number; height: number };

function touchLayoutTests(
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

	permissionTest(
		"expanding a permission request shows its queue beside the same unanswered prompt",
		async ({ page, pendingAgentId }) => {
			await page.setViewportSize(narrow);
			const path = `/#/approval/${encodeURIComponent(pendingAgentId)}`;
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
		},
	);
}

test.describe("touch layout (iOS)", () => {
	test.beforeEach(({ page: _page }, info) => {
		test.skip(info.project.name !== "ios", "iOS only");
	});

	test.describe("Duo outer and inner displays", () => {
		touchLayoutTests(
			{ width: 466, height: 678 },
			{ width: 669, height: 951 },
			false,
		);
	});

	test.describe("iPad landscape and Split View", () => {
		const { defaultBrowserType: _, ...ipad } = devices["iPad Pro 11 landscape"];
		test.use(ipad);
		touchLayoutTests(
			{ width: 507, height: ipad.viewport.height },
			ipad.viewport,
			true,
		);
	});

	test("cover search and sidebar rows spend asymmetric display insets only once", async ({
		page,
		request,
	}) => {
		await page.setViewportSize({ width: 466, height: 678 });
		await page.addInitScript(() => {
			document.addEventListener("DOMContentLoaded", () => {
				document.documentElement.style.setProperty("--sal", "12px");
				document.documentElement.style.setProperty("--sar", "104px");
			});
		});
		await ready(page);
		const search = page.getByLabel("Search agents and messages");
		await expect(search).toBeVisible();
		const fits = await search.evaluate((el) => {
			const input = el as HTMLInputElement;
			const style = getComputedStyle(input);
			const text = document.createElement("canvas").getContext("2d")!;
			text.font = style.font;
			return (
				input.clientWidth -
					parseFloat(style.paddingLeft) -
					parseFloat(style.paddingRight) >=
				text.measureText(input.placeholder).width
			);
		});
		expect(fits).toBe(true);

		const id = await agentId(request, "name=apparish-auth");
		await page.goto(`/#/a/${encodeURIComponent(id)}`);
		await page.setViewportSize({ width: 669, height: 951 });
		const sidebar = page.getByRole("complementary", { name: "Workspace" });
		const project = sidebar.locator('[data-tree-node="m:studio/p:apparish"]');
		const chevron = project.locator(".p-disclose");
		await expect(chevron).toBeVisible();
		await expect
			.poll(async () => {
				const cell = await project.boundingBox();
				const icon = await chevron.boundingBox();
				return cell && icon
					? Math.round(cell.x + cell.width - icon.x - icon.width)
					: Infinity;
			})
			.toBeLessThanOrEqual(10);
		await project.locator("ion-item").tap();
		const label = sidebar.locator(`[data-agent="${id}"] .p-title`);
		await expect(label).toHaveText("apparish-auth");
		await expect
			.poll(async () => (await label.boundingBox())?.width ?? 0)
			.toBeGreaterThan(80);
	});

	test("opening an agent from Settings selects Agents and keeps search accessible beside the session", async ({
		page,
	}) => {
		await page.setViewportSize({ width: 669, height: 951 });
		await page.goto("/#/settings");
		const sidebar = page.getByRole("complementary", { name: "Workspace" });
		await expect(sidebar.getByTestId("tab-settings")).toHaveAttribute(
			"aria-current",
			"page",
		);
		await sidebar.locator('[data-node="m:studio/p:apparish"]').tap();
		await sidebar.getByRole("treeitem", { name: /^apparish-auth,/ }).tap();
		await expect(page).toHaveURL(/#\/a\//);
		await expect(sidebar.getByTestId("tab-agents")).toHaveAttribute(
			"aria-current",
			"page",
		);
		await expect(sidebar.getByTestId("tab-settings")).not.toHaveAttribute(
			"aria-current",
			"page",
		);
		const search = sidebar.getByLabel("Search agents and messages");
		await search.fill("billing");
		await expect(
			sidebar.getByRole("button", { name: "Clear search" }),
		).toBeVisible();
		await sidebar.getByRole("button", { name: "Clear search" }).tap();
		await expect(search).toHaveValue("");
		await expect(search).toBeFocused();
		await page.setViewportSize({ width: 466, height: 678 });
		await expect(
			page.locator("ion-nav > .ion-page:last-child h1"),
		).toBeFocused();
	});

	permissionTest(
		"wide Needs You shows requests once and opens the selected request beside the list",
		async ({ page, pendingAgentId }) => {
			await page.setViewportSize({ width: 669, height: 951 });
			await page.goto("/#/needs");
			const sidebar = page.getByRole("complementary", { name: "Workspace" });
			const pending = sidebar.getByRole("region", { name: "Pending requests" });
			await expect(
				page.getByRole("heading", {
					name: "Select a request from the sidebar",
				}),
			).toBeVisible();
			await expect(page.locator("ion-nav .p-attn:visible")).toHaveCount(0);
			const request = pending.getByRole("button", { name: /apparish-auth/ });
			await request.tap();
			await expect(page).toHaveURL(
				`/#/approval/${encodeURIComponent(pendingAgentId)}`,
			);
			await expect(request).toHaveAttribute("aria-current", "page");
			await expect(
				page.getByRole("button", { name: /^Allow once/ }),
			).toBeVisible();
		},
	);
});

test.describe("touch layout (Android)", () => {
	test.beforeEach(({ page: _page }, info) => {
		test.skip(info.project.name !== "android", "Android only");
	});

	touchLayoutTests(
		{ width: 540, height: 720 },
		{ width: 1114, height: 720 },
		false,
	);

	test("keyboard height changes keep the sidebar and focused draft in place", async ({
		page,
		request,
	}) => {
		const id = await agentId(request, "name=apparish-auth");
		await page.setViewportSize({ width: 669, height: 648 });
		await page.goto(`/#/a/${encodeURIComponent(id)}`);
		const sidebar = page.getByRole("complementary", { name: "Workspace" });
		const draft = page.getByRole("textbox", { name: "Message", exact: true });
		await expect(sidebar).toBeVisible();
		await draft.fill("Keep typing as the keyboard opens.");
		const left = (await draft.boundingBox())!.x;
		await page.setViewportSize({ width: 669, height: 340 });
		await expect(draft).toBeFocused();
		await expect(sidebar).toBeVisible();
		expect((await draft.boundingBox())!.x).toBe(left);
		await page.setViewportSize({ width: 466, height: 340 });
		await expect(sidebar).toBeHidden();
		await expect(draft).toHaveValue("Keep typing as the keyboard opens.");
	});

	test("pending request labels keep their width inside the inset sidebar", async ({
		page,
	}) => {
		await page.setViewportSize({ width: 669, height: 780 });
		await page.goto("/#/needs");
		const sidebar = page.getByRole("complementary", { name: "Workspace" });
		const title = sidebar.locator(".p-attn .p-title").first();
		await expect(title).toBeVisible();
		const usable = (await title.boundingBox())!.width;
		expect(usable).toBeGreaterThan(80);
		await page.evaluate(() => {
			document.documentElement.style.setProperty("--sal", "52px");
			document.documentElement.style.setProperty("--sar", "36px");
		});
		await expect(sidebar).toHaveCSS("padding-left", "52px");
		expect((await title.boundingBox())!.width).toBeCloseTo(usable, 0);
	});
});
