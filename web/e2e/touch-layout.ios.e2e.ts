import { devices } from "@playwright/test";
import { agentId, expect, ready, test } from "./fixtures.ts";
import { permissionTest, touchLayoutTests } from "./touch-layout.shared.ts";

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
	await expect(page.locator("ion-nav > .ion-page:last-child h1")).toBeFocused();
});

permissionTest(
	"wide Needs You shows requests once and opens the selected request beside the list",
	async ({ page, pendingAgentId }) => {
		await page.setViewportSize({ width: 669, height: 951 });
		await page.goto("/#/needs");
		const sidebar = page.getByRole("complementary", { name: "Workspace" });
		const pending = sidebar.getByRole("region", { name: "Pending requests" });
		await expect(
			page.getByRole("heading", { name: "Select a request from the sidebar" }),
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
