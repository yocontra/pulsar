import { expect, type Page } from "@playwright/test";

export async function expectIonicStyledUnderCsp(page: Page) {
	const r = await page.evaluate(() => ({
		styleTags: document.querySelectorAll("style").length,
		adopted: document.adoptedStyleSheets.length,
		header: getComputedStyle(document.querySelector("ion-header")!).display,
		tabbar: (() => {
			const t = document.querySelector('[data-testid="tabbar"]');
			return t ? getComputedStyle(t).position : "fixed";
		})(),
		sliding: document.querySelector("ion-item-sliding")
			? getComputedStyle(document.querySelector("ion-item-sliding")!).display
			: "block",
	}));
	expect(r.styleTags, "inline <style> tags").toBe(0);
	expect(r.adopted, "adopted stylesheets").toBeGreaterThanOrEqual(5);
	expect(r.header).toBe("block");
	expect(r.sliding).toBe("block");
	expect(r.tabbar).toBe("fixed");
}
