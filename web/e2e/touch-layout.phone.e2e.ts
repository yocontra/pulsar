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
	test("resizing keeps conversation, draft and back history", async ({
		page,
		request,
	}) => {
		const path = `/#/a/${encodeURIComponent(await agentId(request, "name=apparish-auth"))}`;
		await page.setViewportSize(startsWide ? wide : narrow);
		await page.goto(path);
		const composer = page.getByRole("textbox", {
			name: "Message",
			exact: true,
		});
		const workspace = page.getByRole("complementary", { name: "Workspace" });
		const nav = workspace.getByRole("navigation", { name: "Main navigation" });
		const draft = "Check the billing session before sending my answer.";
		await composer.fill(draft);
		const stack = await page.locator("ion-nav").elementHandle();
		for (const size of startsWide
			? [wide, narrow, wide]
			: [narrow, wide, narrow]) {
			await page.setViewportSize(size);
			if (size === wide)
				await expect(
					workspace.getByRole("tree", { name: "Machines" }),
				).toBeInViewport();
			else await expect(workspace).toBeHidden();
			await expect(composer).toHaveValue(draft);
			expect(await stack?.evaluate((el) => el.isConnected)).toBe(true);
		}
		await page.goBack();
		await expect(page).toHaveURL(/#\/$/);
		await (startsWide ? nav : page.getByTestId("tabbar"))
			.getByTestId("tab-settings")
			.tap();
		await expect(page).toHaveURL(/#\/settings$/);
	});

	permissionTest(
		"expanding permission request shows queue beside prompt",
		async ({ page, pendingAgentId }) => {
			await page.setViewportSize(narrow);
			await page.goto(`/#/approval/${encodeURIComponent(pendingAgentId)}`);
			const allow = page.getByRole("button", { name: /^Allow once/ });
			await expect(allow).toBeVisible();
			const queue = page
				.getByRole("complementary", { name: "Workspace" })
				.getByLabel("Pending requests");
			await page.setViewportSize(wide);
			await expect(
				queue.getByRole("button", { name: /apparish-auth/ }),
			).toHaveAttribute("aria-current", "page");
			await page.setViewportSize(narrow);
			await expect(queue).toBeHidden();
			await expect(allow).toBeVisible();
		},
	);
}

test.describe("touch layout (iOS)", () => {
	test.beforeEach((_, info) =>
		test.skip(info.project.name !== "ios", "iOS only"),
	);
	test.describe("iPad landscape and Split View", () => {
		const { defaultBrowserType: _, ...ipad } = devices["iPad Pro 11 landscape"];
		test.use(ipad);
		touchLayoutTests(
			{ width: 507, height: ipad.viewport.height },
			ipad.viewport,
			true,
		);
	});
	test("cover search, Settings->Agents, and wide Needs You", async ({
		page,
		request,
	}) => {
		await page.setViewportSize({ width: 466, height: 678 });
		await ready(page);
		await expect(page.getByLabel("Search agents and messages")).toBeVisible();
		await page.goto("/#/settings");
		await page.setViewportSize({ width: 669, height: 951 });
		const sidebar = page.getByRole("complementary", { name: "Workspace" });
		await sidebar.locator('[data-node="m:studio/p:apparish"]').tap();
		await sidebar.getByRole("treeitem", { name: /^apparish-auth,/ }).tap();
		await expect(sidebar.getByTestId("tab-agents")).toHaveAttribute(
			"aria-current",
			"page",
		);
		await mockRealtime(request, {
			action: "needs-you",
			id: await agentId(request, "name=apparish-auth"),
		});
		try {
			await page.goto("/#/needs");
			await expect(
				page.getByRole("heading", {
					name: "Select a request from the sidebar",
				}),
			).toBeVisible();
			const req = sidebar
				.getByRole("region", { name: "Pending requests" })
				.getByRole("button", { name: /apparish-auth/ });
			await req.tap();
			await expect(req).toHaveAttribute("aria-current", "page");
		} finally {
			await restoreMock(request);
		}
	});
});

test.describe("touch layout (Android)", () => {
	test.beforeEach((_, info) =>
		test.skip(info.project.name !== "android", "Android only"),
	);
	touchLayoutTests(
		{ width: 540, height: 720 },
		{ width: 1114, height: 720 },
		false,
	);
	test("keyboard height and inset changes keep sidebar and focused draft intact", async ({
		page,
		request,
	}) => {
		await page.setViewportSize({ width: 669, height: 648 });
		await page.goto(
			`/#/a/${encodeURIComponent(await agentId(request, "name=apparish-auth"))}`,
		);
		const sidebar = page.getByRole("complementary", { name: "Workspace" });
		const draft = page.getByRole("textbox", { name: "Message", exact: true });
		await draft.fill("Keep typing as the keyboard opens.");
		const left = (await draft.boundingBox())!.x;
		await page.setViewportSize({ width: 669, height: 340 });
		await expect(draft).toBeFocused();
		expect((await draft.boundingBox())!.x).toBe(left);
		await page.setViewportSize({ width: 466, height: 340 });
		await expect(sidebar).toBeHidden();
		await expect(draft).toHaveValue("Keep typing as the keyboard opens.");
	});
});
