import type { Page } from "@playwright/test";
import { agentId, expect, test } from "./fixtures.ts";
import { setInsets } from "./ui-audit.ts";

const PORTRAIT = { top: 59, bottom: 34, left: 0, right: 0, fontSize: 17 };
const LANDSCAPE = { top: 0, bottom: 21, left: 59, right: 59, fontSize: 17 };

async function painted(
	page: Page,
	errors: string[],
	clip: { x: number; y: number; width: number; height: number },
) {
	const before = errors.length;
	const png = await page.screenshot({ clip, scale: "css" });
	errors.push(
		...errors
			.splice(before)
			.filter((e) => !/^Refused to apply a stylesheet/.test(e)),
	);
	return page.evaluate(async (b64) => {
		const bmp = await createImageBitmap(
			new Blob([Uint8Array.from(atob(b64), (c) => c.charCodeAt(0))]),
		);
		const cv = new OffscreenCanvas(bmp.width, bmp.height);
		const cx = cv.getContext("2d")!;
		cx.drawImage(bmp, 0, 0);
		const d = cx.getImageData(0, 0, bmp.width, bmp.height).data;
		const lum: number[] = [];
		for (let i = 0; i < d.length; i += 4)
			lum.push(0.2126 * d[i]! + 0.7152 * d[i + 1]! + 0.0722 * d[i + 2]!);
		return Math.round(lum.sort((a, b) => a - b)[lum.length >> 1]!);
	}, png.toString("base64"));
}

test("bars and pushed pages follow Appearance live and clear landscape insets", async ({
	page,
	request,
	errors,
}, info) => {
	const { width } = page.viewportSize()!;
	await setInsets(page, PORTRAIT, true);
	await page.emulateMedia({ colorScheme: "light" });
	await page.goto("/#/settings");
	const group = page.getByRole("radiogroup", { name: "Appearance" });
	await group.waitFor();
	const tabbar = page.getByTestId("tabbar");
	const expectAll = async (ok: (l: number) => boolean, scheme: string) => {
		const c = await page.evaluate(() => {
			const cv = document.createElement("canvas");
			cv.width = cv.height = 1;
			const cx = cv.getContext("2d")!;
			const lum = (col: string) => {
				cx.clearRect(0, 0, 1, 1);
				cx.fillStyle = col;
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
		expect(ok(c.body) && ok(c.meta) && c.scheme === scheme).toBe(true);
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
	await group.getByRole("radio", { name: "Dark" }).tap();
	await page.evaluate(
		(id) => (location.hash = `#/a/${encodeURIComponent(id)}`),
		await agentId(request, "name=codex@apparish"),
	);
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

	await page.setViewportSize({ width: 852, height: 393 });
	await setInsets(page, LANDSCAPE, true);
	await page.goto("/?landscape=1#/settings");
	const tabs = page.getByTestId("tabbar").locator("[data-testid^=tab-]");
	await expect(tabs).toHaveCount(4);
	for (const b of await tabs.evaluateAll((els) =>
		els.map((e) => e.getBoundingClientRect().toJSON() as DOMRect),
	)) {
		expect(b.left).toBeGreaterThanOrEqual(LANDSCAPE.left);
		expect(b.right).toBeLessThanOrEqual(852 - LANDSCAPE.right);
		expect(b.bottom).toBeLessThanOrEqual(
			393 - (info.project.name === "ios" ? 13 : LANDSCAPE.bottom),
		);
	}
});
