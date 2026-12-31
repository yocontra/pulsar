import type { Browser } from "@e2e-dev/web";

export async function openWorkGroups(
	browser: Browser,
	rootSelector = ".transcript",
) {
	await browser.evaluate((sel) => {
		const root = document.querySelector(sel) ?? document;
		const groups = root.querySelectorAll("details.ds-work-group:not([open])");
		for (const group of groups) (group as HTMLDetailsElement).open = true;
		return null;
	}, rootSelector);
}

export async function openContainingWorkGroups(
	browser: Browser,
	selector: string,
) {
	await browser.evaluate((sel) => {
		const el = document.querySelector(sel);
		if (!el) return null;
		let cur: Element | null = el.parentElement;
		while (cur) {
			if (cur.tagName === "DETAILS" && cur.classList.contains("ds-work-group"))
				(cur as HTMLDetailsElement).open = true;
			cur = cur.parentElement;
		}
		return null;
	}, selector);
}

export async function expandWorkGroupsForLayout(
	browser: Browser,
	rootSelector = "body",
) {
	await openWorkGroups(browser, rootSelector);
}
