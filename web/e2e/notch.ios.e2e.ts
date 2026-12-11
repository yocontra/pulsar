import type { Page } from "@playwright/test";
import {
	agentId,
	expect,
	ready,
	scrollConversationUp,
	test,
} from "./fixtures.ts";
import { mockRealtime } from "./helpers.ts";
import { animationsDone } from "./ui-audit.ts";
import { expandWorkGroupsForLayout } from "./work-groups.ts";

type Insets = { top: number; bottom: number; left: number; right: number };

const RUNS: [
	name: string,
	scheme: "light" | "dark",
	w: number,
	h: number,
	ins: Insets,
][] = [
	["portrait", "light", 393, 852, { top: 59, bottom: 34, left: 0, right: 0 }],
	["landscape", "dark", 852, 393, { top: 0, bottom: 21, left: 59, right: 59 }],
];

async function setInsets(page: Page, ins: Insets) {
	await page.addInitScript((ins) => {
		const apply = () => {
			const r = document.documentElement?.style;
			if (!r) return;
			r.setProperty("font-size", "17px");
			r.setProperty("--sat", `${ins.top}px`);
			r.setProperty("--sab", `${ins.bottom}px`);
			r.setProperty("--sal", `${ins.left}px`);
			r.setProperty("--sar", `${ins.right}px`);
		};
		apply();
		document.addEventListener("DOMContentLoaded", apply);
		try {
			localStorage.setItem("pulsar.installHint", "1");
		} catch {}
	}, ins);
}

function insetViolations(page: Page, ins: Insets) {
	return page.evaluate((ins) => {
		const vw = document.documentElement.clientWidth;
		const vh = innerHeight;
		const BOXES =
			"input,textarea,select,img,svg,ion-icon,ion-toggle,ion-checkbox";
		const BUTTONS =
			"button,ion-button,ion-back-button,ion-segment-button,[role=button],[role=tab],[role=radio]";
		const scroller = (el: Element): Element | null => {
			for (let e: Element | null = el; e; e = e.parentElement) {
				if (e.getAttribute("slot") === "fixed") return null;
				if (e.tagName === "ION-CONTENT")
					return e.shadowRoot?.querySelector(".inner-scroll") ?? e;
				const oy = getComputedStyle(e).overflowY;
				if (
					(oy === "auto" || oy === "scroll") &&
					e.scrollHeight > e.clientHeight
				)
					return e;
			}
			return null;
		};
		const problems = new Set<string>();
		for (const el of document.body.querySelectorAll<HTMLElement>("*")) {
			if ((el.closest("svg") && el.tagName !== "SVG") || el.id === "__device")
				continue;
			const control =
				el.matches(BOXES) ||
				(el.matches(BUTTONS) && el.childElementCount === 0);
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
			const width = r.right - r.left;
			const height = r.bottom - r.top;
			if (
				width < 2 ||
				height < 2 ||
				r.right <= 0 ||
				r.left >= vw ||
				r.bottom <= 0 ||
				r.top >= vh
			)
				continue;
			const hit = document.elementFromPoint(
				Math.min(vw - 1, Math.max(0, r.left + width / 2)),
				Math.min(vh - 1, Math.max(0, r.top + height / 2)),
			);
			if (!hit || !(hit === el || el.contains(hit) || hit.contains(el)))
				continue;
			const name = `${el.tagName.toLowerCase()} "${(el.textContent ?? el.getAttribute("aria-label") ?? "").trim().slice(0, 30)}"`;
			if (r.top < ins.top - 0.5 && !((scroller(el)?.scrollTop ?? 0) > 0))
				problems.add(`${name} under top inset`);
			if (r.left < ins.left - 0.5) problems.add(`${name} under left inset`);
			if (r.right > vw - ins.right + 0.5)
				problems.add(`${name} under right inset`);
			if (r.bottom > vh - ins.bottom + 0.5 && scroller(el) === null)
				problems.add(`${name} under bottom inset`);
		}
		return [...problems];
	}, ins);
}

type Ids = { codex: string; auth: string };
const SCREENS: [name: string, open: (page: Page, ids: Ids) => Promise<void>][] =
	[
		["home", async (p) => void (await ready(p))],
		[
			"agent",
			async (p, { codex }) => {
				await p.goto(`/#/a/${encodeURIComponent(codex)}`);
				await p.locator(".transcript .ev:visible").first().waitFor();
				await p.locator(".m-composer").waitFor();
			},
		],
		[
			"agent with approval",
			async (p, { auth }) => {
				await p.goto(`/#/a/${encodeURIComponent(auth)}`);
				await p.locator(".prompt-inline").first().waitFor();
				const banner = p.locator(".p-approval-banner");
				await expandWorkGroupsForLayout(
					p.locator(".p-agent-body .transcript:visible"),
				);
				const scroller = p.locator(
					".p-agent-body .ds-scroller > div:first-child",
				);
				await expect
					.poll(async () => {
						await scrollConversationUp(scroller, "top");
						return banner.isVisible();
					})
					.toBe(true);
			},
		],
		[
			"subagent",
			async (p, { auth }) => {
				const sub = `${auth}/sub:a4mate`;
				await p.goto(`/#/s/${encodeURIComponent(sub)}`);
				await p.locator(`[data-subagent-page="${sub}"]`).waitFor();
			},
		],
		[
			"needs you",
			async (p) => {
				await p.goto("/#/needs");
				await p.locator(".p-attn").first().waitFor();
			},
		],
		[
			"settings",
			async (p) => {
				await p.goto("/#/settings");
				await p.getByRole("radiogroup", { name: "Appearance" }).waitFor();
			},
		],
		[
			"broadcast",
			async (p) => {
				await ready(p);
				await p.getByRole("button", { name: "Broadcast…" }).tap();
				await p.getByTestId("match-count").waitFor();
			},
		],
		[
			"search",
			async (p) => {
				await ready(p);
				await p.evaluate(() => {
					location.hash = "#/search";
				});
				await p.locator("#p-search-q").fill("fake timers");
				await p
					.getByRole("region", { name: "Messages" })
					.locator(".msr-row")
					.first()
					.waitFor();
			},
		],
		[
			"files",
			async (p, { auth }) => {
				await p.goto(`/#/file/${encodeURIComponent(auth)}`);
				await p.getByRole("group", { name: "Files" }).last().waitFor();
			},
		],
		[
			"approval",
			async (p, { auth }) => {
				await p.goto(`/#/approval/${encodeURIComponent(auth)}`);
				await p.locator(".prompt-inline .approval-card").waitFor();
			},
		],
		[
			"changes",
			async (p, { auth }) => {
				await p.goto(`/#/changes/${encodeURIComponent(auth)}`);
				await p.locator("ion-title").last().waitFor();
			},
		],
		[
			"pr review",
			async (p, { auth }) => {
				await p.goto(`/#/pr/${encodeURIComponent(auth)}`);
				await p.locator(".prv-phone .prv-title h2").waitFor();
			},
		],
	];

test("the browser bar colour matches the page in each theme, live", async ({
	page,
}) => {
	await page.emulateMedia({ colorScheme: "light" });
	await page.goto("/#/settings");
	const group = page.getByRole("radiogroup", { name: "Appearance" });
	await group.waitFor();
	const barColors = () =>
		page.evaluate(() => {
			const cv = document.createElement("canvas");
			cv.width = cv.height = 1;
			const cx = cv.getContext("2d")!;
			const hex = (c: string) => {
				cx.clearRect(0, 0, 1, 1);
				cx.fillStyle = c;
				cx.fillRect(0, 0, 1, 1);
				const [r, g, b] = cx.getImageData(0, 0, 1, 1).data;
				return `#${[r, g, b].map((x) => x!.toString(16).padStart(2, "0")).join("")}`;
			};
			const meta = [
				...document.querySelectorAll<HTMLMetaElement>(
					'meta[name="theme-color"]',
				),
			].find((m) => !m.media || matchMedia(m.media).matches);
			return {
				meta: meta ? hex(meta.content) : null,
				body: hex(getComputedStyle(document.body).backgroundColor),
			};
		});
	const same = async (what: string) => {
		const c = await barColors();
		expect(c.meta, what).toBe(c.body);
		return c.body;
	};
	expect(await same("system light")).toBe("#eef0f5");
	await page.emulateMedia({ colorScheme: "dark" });
	expect(await same("system dark")).toBe("#090b12");
	await group.getByRole("radio", { name: "Dark" }).tap();
	await page.emulateMedia({ colorScheme: "light" });
	expect(await same("forced dark")).toBe("#090b12");
	await group.getByRole("radio", { name: "System" }).tap();
});

test("installed app hides Add to Home Screen tip and paints fixed status bar", async ({
	page,
	request,
}) => {
	await ready(page);
	await expect(page.locator(".ios-status-bar")).toBeHidden();
	await expect(page.getByRole("complementary", { name: "Tip" })).toBeVisible();
	await expect(page.locator("body")).toHaveCSS("position", "fixed");
	await page.addInitScript(() =>
		Object.defineProperty(navigator, "standalone", { get: () => true }),
	);
	await setInsets(page, RUNS[0]![4]);
	await page.goto("about:blank");
	await ready(page);
	await expect(page.getByRole("complementary", { name: "Tip" })).toHaveCount(0);
	await expect(page.locator("body")).toHaveCSS("position", "absolute");
	const edge = page.locator(".ios-status-bar");
	await expect(edge).toHaveCSS("position", "fixed");
	expect(await edge.boundingBox()).toEqual({
		x: 0,
		y: 0,
		width: await page.evaluate(() => innerWidth),
		height: 59,
	});
	const id = await agentId(request, "name=codex@apparish");
	await page.goto(`/#/a/${encodeURIComponent(id)}`);
	const header = page.locator(".p-agent-header:visible");
	await expect(header).toBeVisible();
	await page.emulateMedia({ colorScheme: "dark" });
	await expect(edge).toHaveCSS("background-color", "rgb(9, 11, 18)");
	await expect(header).toHaveCSS("background-color", "rgb(9, 11, 18)");
});

test.describe("notch and home indicator", () => {
	for (const [layout, scheme, w, h, ins] of RUNS)
		test(`every screen clears the safe areas, ${layout} ${scheme}`, async ({
			page,
			request,
		}) => {
			test.setTimeout(90_000);
			await page.setViewportSize({ width: w, height: h });
			await page.emulateMedia({ colorScheme: scheme });
			await setInsets(page, ins);
			const ids = {
				codex: await agentId(request, "name=codex@apparish"),
				auth: await agentId(request, "name=apparish-auth"),
			};
			for (const [name, open] of SCREENS) {
				if (name === "agent with approval" || name === "approval")
					await mockRealtime(request, {
						action: "needs-you",
						id: ids.auth,
						tool: "Bash",
					});
				await page.goto("about:blank");
				await open(page, ids);
				await animationsDone(page);
				expect.soft(await insetViolations(page, ins), name).toEqual([]);
			}
		});
});
