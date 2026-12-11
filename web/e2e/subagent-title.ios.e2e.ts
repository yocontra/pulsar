import type { Page } from "@playwright/test";
import { agentId, expect, test } from "./fixtures.ts";

const [SUB, NAME] = ["sub:a3nested", "Check the test runner flags"];

const topBar = (page: Page, set?: string) =>
	page.evaluate((txt) => {
		const bar = [
			...document.querySelectorAll<HTMLElement>(".p-sub-header ion-toolbar"),
		].find((b) => b.checkVisibility())!;
		const glyphs = (el: Element) => {
			const range = document.createRange();
			range.selectNodeContents(el);
			const [r, box] = [
				range.getBoundingClientRect(),
				el.getBoundingClientRect(),
			];
			return {
				left: Math.max(r.left, box.left),
				right: Math.min(r.right, box.right),
			};
		};
		const back = bar.querySelector(".p-back")!;
		const label = back.querySelector("span")!;
		if (txt) label.textContent = txt;
		const [h1, sub] = [
			bar.querySelector<HTMLElement>(".p-nav-title h1")!,
			bar.querySelector(".p-nav-sub")!,
		];
		const [actions, title, toolbar, s] = [
			bar.querySelector(".p-agent-actions")!.getBoundingClientRect(),
			h1.getBoundingClientRect(),
			bar.getBoundingClientRect(),
			getComputedStyle(h1),
		];
		return {
			label: label.textContent ?? "",
			actionsFit:
				actions.left >= toolbar.left &&
				actions.right <= toolbar.right + 1 &&
				actions.bottom <= toolbar.bottom + 1 &&
				(actions.left >= title.right - 1 || actions.top >= title.bottom - 1),
			back: back.getBoundingClientRect().right,
			labelClipped: label.scrollWidth > label.clientWidth + 1,
			labelEllipsis: getComputedStyle(label).textOverflow === "ellipsis",
			title: glyphs(h1),
			sub: glyphs(sub),
			titleWidth: h1.clientWidth,
			truncated: h1.scrollWidth > h1.clientWidth + 1,
			ellipsis: s.textOverflow === "ellipsis" && s.overflow === "hidden",
			barRight: toolbar.right,
		};
	}, set);

const direct = async (page: Page, _auth: string, sub: string) => {
	await page.goto("about:blank");
	await page.goto(`/#/s/${encodeURIComponent(sub)}`);
	await page.locator(`[data-subagent-page="${sub}"]`).waitFor();
};

const OPENS: [
	string,
	(page: Page, auth: string, sub: string) => Promise<void>,
	string?,
][] = [
	["Agents", direct],
	[
		"Back",
		async (page, auth, sub) => {
			await page.goto("about:blank");
			await page.goto(`/#/a/${encodeURIComponent(auth)}`);
			const section = page.locator(`[data-subs-section="${auth}"]`).last();
			await section.locator(".p-sa-toggle").click();
			await section
				.locator("[data-subagent]")
				.filter({ hasText: NAME })
				.click();
			await page.locator(`[data-subagent-page="${sub}"]`).waitFor();
		},
	],
	["claude@atlas", direct, "claude@atlas"],
	["MMMMMMMMMMMM", direct, "MMMMMMMMMMMM"],
];

test("subagent title clears back button at 320 px, 23 px text", async ({
	page,
	request,
}) => {
	await page.setViewportSize({ width: 320, height: 700 });
	await page.addInitScript(() => {
		const apply = () =>
			document.documentElement?.style.setProperty("font-size", "23px");
		apply();
		document.addEventListener("DOMContentLoaded", apply);
		document.addEventListener(
			"ionViewDidEnter",
			(e) => {
				if (e.target instanceof HTMLElement) e.target.dataset.entered = "true";
			},
			true,
		);
		try {
			localStorage.setItem("pulsar.showFinishedSubagents", "1");
		} catch {}
	});
	const auth = await agentId(request, "name=apparish-auth");
	const sub = `${auth}/${SUB}`;
	for (const [label, open, set] of OPENS) {
		await open(page, auth, sub);
		await expect(
			page.locator(".ion-page[data-entered=true] .p-sub-header h1").last(),
		).toHaveText(NAME);
		const bar = await topBar(page, set);
		expect(bar.label, label).toBe(label);
		if (label.startsWith("M")) expect(bar.labelEllipsis, label).toBe(true);
		else expect(bar.labelClipped, label).toBe(false);
		expect(bar.title.left, label).toBeGreaterThanOrEqual(bar.back - 0.5);
		expect(bar.sub.left, label).toBeGreaterThanOrEqual(bar.back - 0.5);
		expect(bar.title.right, label).toBeLessThanOrEqual(bar.barRight);
		expect(bar.ellipsis, label).toBe(true);
		expect(bar.actionsFit, label).toBe(true);
		if (label.startsWith("M")) expect(bar.truncated, label).toBe(true);
		expect(bar.titleWidth, label).toBeGreaterThan(80);
	}
});
