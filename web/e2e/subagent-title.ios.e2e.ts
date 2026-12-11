import type { Page } from "@playwright/test";
import { agentId, expect, test } from "./fixtures.ts";

const SUB = "sub:a3nested";
const NAME = "Check the test runner flags";

async function textSize(page: Page, px: number) {
	await page.addInitScript((px) => {
		const apply = () =>
			document.documentElement?.style.setProperty("font-size", `${px}px`);
		apply();
		document.addEventListener("DOMContentLoaded", apply);
	}, px);
}

function topBar(page: Page, set?: string) {
	return page.evaluate((set) => {
		const bar = [
			...document.querySelectorAll<HTMLElement>(".p-sub-header ion-toolbar"),
		].find((b) => b.checkVisibility())!;
		const glyphs = (el: Element) => {
			const range = document.createRange();
			range.selectNodeContents(el);
			const r = range.getBoundingClientRect();
			const box = el.getBoundingClientRect();
			return {
				left: Math.max(r.left, box.left),
				right: Math.min(r.right, box.right),
			};
		};
		const back = bar.querySelector(".p-back")!;
		const label = back.querySelector("span")!;
		if (set) label.textContent = set;
		const h1 = bar.querySelector<HTMLElement>(".p-nav-title h1")!;
		const sub = bar.querySelector(".p-nav-sub")!;
		const actions = bar
			.querySelector(".p-agent-actions")!
			.getBoundingClientRect();
		const title = h1.getBoundingClientRect();
		const toolbar = bar.getBoundingClientRect();
		const s = getComputedStyle(h1);
		return {
			label: label.textContent ?? "",
			actionsFit:
				actions.left >= toolbar.left &&
				actions.right <= toolbar.right + 1 &&
				actions.bottom <= toolbar.bottom + 1 &&
				(actions.left >= title.right - 1 || actions.top >= title.bottom - 1),
			back: back.getBoundingClientRect().right,
			labelGlyphs: glyphs(label),
			labelClipped: label.scrollWidth > label.clientWidth + 1,
			labelEllipsis: getComputedStyle(label).textOverflow === "ellipsis",
			title: glyphs(h1),
			sub: glyphs(sub),
			titleWidth: h1.clientWidth,
			truncated: h1.scrollWidth > h1.clientWidth + 1,
			ellipsis: s.textOverflow === "ellipsis" && s.overflow === "hidden",
			barRight: bar.getBoundingClientRect().right,
		};
	}, set);
}

type Open = [
	label: string,
	open: (page: Page, auth: string, sub: string) => Promise<void>,
	set?: string,
];

async function direct(page: Page, _auth: string, sub: string) {
	await page.goto("about:blank");
	await page.goto(`/#/s/${encodeURIComponent(sub)}`);
	await page.locator(`[data-subagent-page="${sub}"]`).waitFor();
}

const OPENS: Open[] = [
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

for (const [w, px] of [
	[375, 17],
	[320, 17],
	[375, 20],
	[320, 20],
	[375, 23],
	[320, 23],
] as const)
	test(`the subagent's title clears its back button at ${w} px, ${px} px text`, async ({
		page,
		request,
	}) => {
		await page.setViewportSize({ width: w, height: 700 });
		await textSize(page, px);
		await page.addInitScript(() => {
			document.addEventListener(
				"ionViewDidEnter",
				(event) => {
					if (event.target instanceof HTMLElement)
						event.target.dataset.entered = "true";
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
			await expect(page.locator(".p-sub-header h1").last()).toHaveText(NAME);
			await expect(
				page.locator(".ion-page[data-entered=true] .p-sub-header h1").last(),
			).toHaveText(NAME);
			const bar = await topBar(page, set);
			const what = `${label} at ${w} px, ${px} px text`;
			expect(bar.label, what).toBe(label);
			if (label.startsWith("M")) expect(bar.labelEllipsis, what).toBe(true);
			else expect(bar.labelClipped, `${what}: back title clipped`).toBe(false);
			expect(
				bar.title.left,
				`${what}: title under the back button`,
			).toBeGreaterThanOrEqual(bar.back - 0.5);
			expect(
				bar.sub.left,
				`${what}: status under the back button`,
			).toBeGreaterThanOrEqual(bar.back - 0.5);
			expect(bar.title.right, what).toBeLessThanOrEqual(bar.barRight);
			expect(bar.ellipsis, what).toBe(true);
			expect(
				bar.actionsFit,
				`${what}: actions overlap or leave the toolbar`,
			).toBe(true);
			if (w === 320 && label.startsWith("M"))
				expect(bar.truncated, `${what}: not truncated`).toBe(true);
			expect(bar.titleWidth, `${what}: title squeezed`).toBeGreaterThan(80);
		}
	});
