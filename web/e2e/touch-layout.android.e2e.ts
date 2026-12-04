import { agentId, expect, test } from "./fixtures.ts";
import { touchLayoutTests } from "./touch-layout.shared.ts";

// A touch window that spans the desktop width breakpoint.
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
