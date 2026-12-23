import { expect, test } from "./fixtures.ts";
import { isPhone, openComposer, VIEWPORTS } from "./helpers.ts";

test("chat delivery shares the Mode row and keeps the draft", async ({
	page,
	request,
}) => {
	const phone = isPhone();
	await page.setViewportSize(phone ? VIEWPORTS.mini : VIEWPORTS.laptop);
	const dock = await openComposer(
		page,
		request,
		"name=codex@apparish machine=studio",
	);
	const mode = dock.getByTestId("mode-chip");
	await expect(mode).toBeVisible();
	const chip = dock.getByRole("button", { name: /^Delivery: / });
	await expect(chip).toHaveText("Next turn");
	await expect(dock.getByRole("radiogroup", { name: "Delivery" })).toHaveCount(
		0,
	);
	const field = dock.locator(".composer-input");
	await field.fill("Keep this draft");
	const before = (await dock.boundingBox())!;
	if (phone) expect(before.height).toBeLessThan(110);
	if (phone) await page.setViewportSize({ width: 320, height: 700 });
	const role = phone ? "menuitem" : "menuitemradio";
	let current = "Next turn";
	for (const name of ["Send now", "Don't wake", "Next turn"]) {
		const m = (await mode.boundingBox())!;
		const d = (await chip.boundingBox())!;
		expect(Math.abs(m.y + m.height / 2 - d.y - d.height / 2)).toBeLessThan(1);
		expect(m.x + m.width).toBeLessThanOrEqual(d.x);
		expect(d.x + d.width).toBeLessThanOrEqual(page.viewportSize()!.width);
		if (phone) await chip.tap();
		else await chip.click();
		const menu = page.getByRole("menu", { name: "Delivery" });
		await expect(menu).toBeInViewport({ ratio: 0.999 });
		await expect(menu.getByRole(role, { name: current })).toHaveAttribute(
			phone ? "aria-current" : "aria-checked",
			"true",
		);
		const item = menu.getByRole(role, { name });
		if (phone) await item.tap();
		else await item.click();
		await expect(chip).toHaveText(name);
		await expect(menu).toHaveCount(0);
		await expect(field).toHaveValue("Keep this draft");
		current = name;
	}
});
