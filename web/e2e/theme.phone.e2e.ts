import type { Page } from "@playwright/test";
import { agentId, expect, test } from "./fixtures.ts";

type Insets = { top: number; bottom: number; left: number; right: number };
const PORTRAIT: Insets = { top: 59, bottom: 34, left: 0, right: 0 };
const LANDSCAPE: Insets = { top: 0, bottom: 21, left: 59, right: 59 };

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

async function painted(
	page: Page,
	errors: string[],
	clip: { x: number; y: number; width: number; height: number },
) {
	const before = errors.length;
	const png = await page.screenshot({ clip, scale: "css" });
	const during = errors.splice(before);
	errors.push(
		...during.filter((e) => !/^Refused to apply a stylesheet/.test(e)),
	);
	return page.evaluate(async (b64) => {
		const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
		const bmp = await createImageBitmap(new Blob([bytes]));
		const cv = new OffscreenCanvas(bmp.width, bmp.height);
		const cx = cv.getContext("2d")!;
		cx.drawImage(bmp, 0, 0);
		const d = cx.getImageData(0, 0, bmp.width, bmp.height).data;
		const lum: number[] = [];
		for (let i = 0; i < d.length; i += 4)
			lum.push(0.2126 * d[i]! + 0.7152 * d[i + 1]! + 0.0722 * d[i + 2]!);
		lum.sort((a, b) => a - b);
		return Math.round(lum[lum.length >> 1]!);
	}, png.toString("base64"));
}

test("bars and pushed pages follow Appearance live and update theme-color synchronously", async ({
	page,
	request,
	errors,
}) => {
	const { width } = page.viewportSize()!;
	await setInsets(page, PORTRAIT);
	await page.emulateMedia({ colorScheme: "light" });
	await page.goto("/#/settings");
	const group = page.getByRole("radiogroup", { name: "Appearance" });
	await group.waitFor();
	const tabbar = page.getByTestId("tabbar");
	await expect(tabbar).toBeVisible();

	const chrome = () =>
		page.evaluate(() => {
			const cv = document.createElement("canvas");
			cv.width = cv.height = 1;
			const cx = cv.getContext("2d")!;
			const lum = (c: string) => {
				cx.clearRect(0, 0, 1, 1);
				cx.fillStyle = c;
				cx.fillRect(0, 0, 1, 1);
				const [r, g, b] = cx.getImageData(0, 0, 1, 1).data;
				return Math.round(0.2126 * r! + 0.7152 * g! + 0.0722 * b!);
			};
			const meta = [
				...document.querySelectorAll<HTMLMetaElement>(
					'meta[name="theme-color"]',
				),
			].find((m) => !m.media || matchMedia(m.media).matches);
			return {
				scheme:
					document.querySelector<HTMLMetaElement>('meta[name="color-scheme"]')
						?.content ?? "",
				meta: meta ? lum(meta.content) : -1,
				body: lum(getComputedStyle(document.body).backgroundColor),
			};
		});
	const expectAll = async (ok: (l: number) => boolean, scheme: string) => {
		const c = await chrome();
		expect(ok(c.body)).toBe(true);
		expect(ok(c.meta)).toBe(true);
		expect(c.scheme).toBe(scheme);
		expect(
			ok(
				await painted(page, errors, {
					x: 0,
					y: 0,
					width,
					height: PORTRAIT.top + 44,
				}),
			),
		).toBe(true);
		expect(ok(await painted(page, errors, (await tabbar.boundingBox())!))).toBe(
			true,
		);
	};

	await expectAll((l) => l > 190, "light dark");
	await group.getByRole("radio", { name: "Dark" }).tap();
	await expectAll((l) => l < 60, "dark");
	await group.getByRole("radio", { name: "Light" }).tap();
	await page.emulateMedia({ colorScheme: "dark" });
	await expectAll((l) => l > 190, "light");

	const metaSync = await page.evaluate(() => {
		[...document.querySelectorAll<HTMLElement>('[role="radio"]')]
			.find((el) => el.textContent?.trim() === "Dark")!
			.click();
		const meta = [
			...document.querySelectorAll<HTMLMetaElement>('meta[name="theme-color"]'),
		].find((m) => !m.media || matchMedia(m.media).matches);
		return {
			theme: document.documentElement.dataset.theme ?? "",
			meta: meta?.content ?? "",
		};
	});
	expect(metaSync.theme).toBe("dark");
	expect(metaSync.meta).toBeTruthy();

	const id = await agentId(request, "name=codex@apparish");
	await page.evaluate((agent) => {
		location.hash = `#/a/${encodeURIComponent(agent)}`;
	}, id);
	await page.locator(".m-composer").waitFor();
	await expect
		.poll(() =>
			painted(page, errors, { x: 0, y: 0, width, height: PORTRAIT.top + 44 }),
		)
		.toBeLessThan(60);
	expect(
		await painted(
			page,
			errors,
			(await page.locator(".m-composer").boundingBox())!,
		),
	).toBeLessThan(90);
});

test("safe-area insets reach every component library and landscape clears insets", async ({
	page,
}, info) => {
	await page.goto("/#/settings");
	await page.getByRole("radiogroup", { name: "Appearance" }).waitFor();
	const wiring = await page.evaluate(() => {
		const sets: Record<string, string[]> = {};
		const walk = (rules: CSSRuleList) => {
			for (const r of rules) {
				if ("cssRules" in r && (r as CSSGroupingRule).cssRules)
					walk((r as CSSGroupingRule).cssRules);
				if (!(r instanceof CSSStyleRule)) continue;
				for (const v of ["--sat", "--sab", "--sal", "--sar"]) {
					const val = r.style.getPropertyValue(v).trim();
					if (val) {
						sets[v] ??= [];
						sets[v].push(`${r.selectorText}|${val}`);
					}
				}
			}
		};
		for (const s of document.styleSheets)
			try {
				walk(s.cssRules);
			} catch {}
		const root = getComputedStyle(document.documentElement);
		const k = getComputedStyle(
			document.querySelector("[data-testid=tabbar]") ??
				document.documentElement,
		);
		return {
			viewport:
				document.querySelector<HTMLMetaElement>('meta[name="viewport"]')
					?.content ?? "",
			sets,
			ion: root.getPropertyValue("--ion-safe-area-bottom").trim(),
			konsta: k.getPropertyValue("--k-safe-area-bottom").trim(),
			sab: root.getPropertyValue("--sab").trim(),
		};
	});
	expect(wiring.viewport).toContain("viewport-fit=cover");
	for (const [v, side] of [
		["--sat", "top"],
		["--sab", "bottom"],
		["--sal", "left"],
		["--sar", "right"],
	] as const)
		expect(
			wiring.sets[v]
				?.map((x) => x.replace(/\s+/g, ""))
				.filter((x) => /^(:root|html)\|/.test(x)),
		).toEqual([`:root|env(safe-area-inset-${side},0px)`]);
	expect(wiring.ion).toBe(wiring.sab);
	expect(wiring.konsta).toBe(wiring.sab);

	const ios = info.project.name === "ios";
	await page.setViewportSize({ width: 852, height: 393 });
	await setInsets(page, LANDSCAPE);
	await page.goto("/#/settings");
	const tabs = page.getByTestId("tabbar").locator("[data-testid^=tab-]");
	await expect(tabs).toHaveCount(4);
	for (const b of await tabs.evaluateAll((els) =>
		els.map((e) => e.getBoundingClientRect().toJSON() as DOMRect),
	)) {
		expect(b.left).toBeGreaterThanOrEqual(LANDSCAPE.left);
		expect(b.right).toBeLessThanOrEqual(852 - LANDSCAPE.right);
		expect(b.bottom).toBeLessThanOrEqual(393 - (ios ? 13 : LANDSCAPE.bottom));
	}
});
