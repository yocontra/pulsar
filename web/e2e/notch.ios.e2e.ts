import type { Page } from "@playwright/test";
import {
	agentId,
	expect,
	ready,
	scrollConversationUp,
	test,
} from "./fixtures.ts";
import { mockRealtime } from "./helpers.ts";
import { animationsDone, setInsets } from "./ui-audit.ts";
import { expandWorkGroupsForLayout } from "./work-groups.ts";

type Insets = {
	top: number;
	bottom: number;
	left: number;
	right: number;
	fontSize: number;
};
const RUNS: [string, "light" | "dark", number, number, Insets][] = [
	[
		"portrait",
		"light",
		393,
		852,
		{ top: 59, bottom: 34, left: 0, right: 0, fontSize: 17 },
	],
	[
		"landscape",
		"dark",
		852,
		393,
		{ top: 0, bottom: 21, left: 59, right: 59, fontSize: 17 },
	],
];

const insetViolations = (page: Page, ins: Insets) =>
	page.evaluate((i) => {
		const [vw, vh, problems] = [
			document.documentElement.clientWidth,
			innerHeight,
			new Set<string>(),
		];
		const scroller = (el: Element): Element | null => {
			for (let e: Element | null = el; e; e = e.parentElement) {
				if (e.getAttribute("slot") === "fixed") return null;
				if (e.tagName === "ION-CONTENT")
					return e.shadowRoot?.querySelector(".inner-scroll") ?? e;
				if (
					["auto", "scroll"].includes(getComputedStyle(e).overflowY) &&
					e.scrollHeight > e.clientHeight
				)
					return e;
			}
			return null;
		};
		for (const el of document.body.querySelectorAll<HTMLElement>("*")) {
			if ((el.closest("svg") && el.tagName !== "SVG") || el.id === "__device")
				continue;
			const control =
				el.matches(
					"input,textarea,select,img,svg,ion-icon,ion-toggle,ion-checkbox",
				) ||
				(el.matches(
					"button,ion-button,ion-back-button,ion-segment-button,[role=button],[role=tab],[role=radio]",
				) &&
					el.childElementCount === 0);
			const texts = [...el.childNodes].filter(
				(n) => n.nodeType === 3 && (n.textContent ?? "").trim(),
			);
			if (
				(!control && !texts.length) ||
				!el.checkVisibility({ opacityProperty: true, visibilityProperty: true })
			)
				continue;
			let b: DOMRect;
			if (control) b = el.getBoundingClientRect();
			else {
				const range = document.createRange();
				range.setStartBefore(texts[0]!);
				range.setEndAfter(texts[texts.length - 1]!);
				b = range.getBoundingClientRect();
			}
			const r = { left: b.left, top: b.top, right: b.right, bottom: b.bottom };
			for (let e: Element | null = el; e; e = e.parentElement) {
				const s = getComputedStyle(e);
				if (s.overflowX === "visible" && s.overflowY === "visible") continue;
				const c = e.getBoundingClientRect();
				if (s.overflowX !== "visible") {
					r.left = Math.max(r.left, c.left);
					r.right = Math.min(r.right, c.right);
				}
				if (s.overflowY !== "visible") {
					r.top = Math.max(r.top, c.top);
					r.bottom = Math.min(r.bottom, c.bottom);
				}
			}
			const [w, h] = [r.right - r.left, r.bottom - r.top];
			if (
				w < 2 ||
				h < 2 ||
				r.right <= 0 ||
				r.left >= vw ||
				r.bottom <= 0 ||
				r.top >= vh
			)
				continue;
			const hit = document.elementFromPoint(
				Math.min(vw - 1, Math.max(0, r.left + w / 2)),
				Math.min(vh - 1, Math.max(0, r.top + h / 2)),
			);
			if (!hit || !(hit === el || el.contains(hit) || hit.contains(el)))
				continue;
			const name = `${el.tagName.toLowerCase()} "${(el.textContent ?? el.getAttribute("aria-label") ?? "").trim().slice(0, 30)}"`;
			if (r.top < i.top - 0.5 && !((scroller(el)?.scrollTop ?? 0) > 0))
				problems.add(`${name} under top inset`);
			if (r.left < i.left - 0.5) problems.add(`${name} under left inset`);
			if (r.right > vw - i.right + 0.5)
				problems.add(`${name} under right inset`);
			// The message dock goes into the inset on purpose; its controls stay
			// above the home indicator bar (5 px high, 8 px from the edge).
			const bottom = el.closest(".m-composer") ? 14 : i.bottom;
			if (r.bottom > vh - bottom + 0.5 && scroller(el) === null)
				problems.add(`${name} under bottom inset`);
		}
		return [...problems];
	}, ins);

const SCREENS: [string, (page: Page, auth: string) => Promise<void>][] = [
	["home", async (p) => void (await ready(p))],
	[
		"agent with approval",
		async (p, auth) => {
			await p.goto(`/#/a/${encodeURIComponent(auth)}`);
			await p.locator(".prompt-inline").first().waitFor();
			await expandWorkGroupsForLayout(
				p.locator(".p-agent .transcript:visible"),
			);
			const scroller = p.locator(".p-agent .ds-scroller > div:first-child");
			await expect
				.poll(async () => {
					await scrollConversationUp(scroller, "top");
					return p.locator(".p-approval-banner").isVisible();
				})
				.toBe(true);
		},
	],
	[
		"files",
		async (p, auth) => {
			await p.goto(`/#/file/${encodeURIComponent(auth)}`);
			await p.getByRole("group", { name: "Files" }).last().waitFor();
		},
	],
	[
		"pr review",
		async (p, auth) => {
			await p.goto(`/#/pr/${encodeURIComponent(auth)}`);
			await p.locator(".prv-phone .prv-title h2").waitFor();
		},
	],
];

test("browser bar colour and installed status bar match theme", async ({
	page,
	request,
}) => {
	await page.emulateMedia({ colorScheme: "dark" });
	await ready(page);
	await expect(page.getByRole("complementary", { name: "Tip" })).toBeVisible();
	await page.addInitScript(() =>
		Object.defineProperty(navigator, "standalone", { get: () => true }),
	);
	await setInsets(page, RUNS[0]![4], true);
	await page.goto("about:blank");
	await ready(page);
	await expect(page.getByRole("complementary", { name: "Tip" })).toHaveCount(0);
	const edge = page.locator(".ios-status-bar");
	expect((await edge.boundingBox())?.height).toBe(59);
	await page.goto(
		`/#/a/${encodeURIComponent(await agentId(request, "name=codex@apparish"))}`,
	);
	const header = page.getByTestId("agent-bar").last();
	await expect(header).toBeVisible();
	const checkEdge = async (color: string) => {
		await expect(edge).toHaveCSS("background-color", color);
		await expect(edge).toHaveCSS("background-image", "none");
		await expect(header).toHaveCSS("background-color", color);
		await expect(header).toHaveCSS("backdrop-filter", "none");
	};
	await checkEdge("rgb(14, 15, 20)");
	await page.emulateMedia({ colorScheme: "light" });
	await scrollConversationUp(
		page.locator(".p-agent .ds-scroller > div:first-child").last(),
		"top",
	);
	await checkEdge("rgb(244, 245, 248)");
});

test.describe("notch and home indicator", () => {
	for (const [layout, scheme, w, h, ins] of RUNS) {
		test(`every screen clears safe areas, ${layout} ${scheme}`, async ({
			page,
			request,
		}) => {
			test.setTimeout(90_000);
			await page.setViewportSize({ width: w, height: h });
			await page.emulateMedia({ colorScheme: scheme });
			await setInsets(page, ins, true);
			const auth = await agentId(request, "name=apparish-auth");
			for (const [name, open] of SCREENS) {
				if (name === "agent with approval")
					await mockRealtime(request, {
						action: "needs-you",
						id: auth,
						tool: "Bash",
					});
				await page.goto("about:blank");
				await open(page, auth);
				await animationsDone(page);
				expect.soft(await insetViolations(page, ins), name).toEqual([]);
			}
		});
	}
});
