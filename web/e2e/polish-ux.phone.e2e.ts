import { agentId, expect, localhostBase, test } from "./fixtures.ts";
import {
	auditViewport,
	installMockSpeech,
	restoreMock,
	topPage,
	VIEWPORTS,
} from "./helpers.ts";

test.describe("Polish, deep links & voice (Duo, iPhone 13 mini, iPad)", () => {
	test.afterEach(async ({ request }) => {
		await restoreMock(request);
	});

	test("safe prompt deep link + two-way voice on iPhone Duo unfolded (626x890)", async ({
		page,
		request,
		errors,
	}) => {
		const authId = await agentId(request, "name=apparish-auth machine=studio");
		await page.setViewportSize(VIEWPORTS.duoInner);
		await installMockSpeech(page);

		let autoSendCount = 0;
		page.on("request", (req) => {
			if (req.method() === "POST" && req.url().includes("/api/v1/send")) {
				autoSendCount++;
			}
		});

		const promptText = "Check staged changes on auth";
		await page.goto(
			`${localhostBase()}/?prompt=${encodeURIComponent(promptText)}&agent=${encodeURIComponent(authId)}`,
		);

		const cur = topPage(page);
		const banner = cur.locator("[data-deeplink-banner]");
		await expect(banner).toBeVisible();
		await expect(cur.locator(".composer-input")).toHaveValue(promptText);
		expect(page.url()).not.toContain("prompt=");
		expect(autoSendCount).toBe(0);

		const ttsToggle = cur.locator("[data-voice-tts]");
		await expect(ttsToggle).toBeVisible();
		await auditViewport(page, "duo-626x890-deeplink-voice", {
			width: VIEWPORTS.duoInner.width,
			tolerance: 1,
			scheme: "light",
			errors,
		});
		await auditViewport(page, "duo-626x890-deeplink-voice", {
			width: VIEWPORTS.duoInner.width,
			tolerance: 1,
			scheme: "dark",
			errors,
		});

		await cur.getByRole("button", { name: "Read last reply" }).click();
		const spoken = await page.evaluate(
			() =>
				(window as unknown as { __spokenCalls: Array<{ text: string }> })
					.__spokenCalls,
		);
		expect(spoken.length).toBeGreaterThan(0);

		await banner.getByRole("button", { name: "Clear" }).click();
		await expect(banner).toHaveCount(0);
	});

	test("renders cleanly with zero overflow across Duo cover (466), iPhone 13 mini (375), and iPad (820)", async ({
		page,
		request,
		errors,
	}) => {
		const authId = await agentId(request, "name=apparish-auth machine=studio");
		await installMockSpeech(page);

		for (const vp of [
			{ name: "duo-cover-466x678", ...VIEWPORTS.duoCover },
			{ name: "mini-375x812", ...VIEWPORTS.mini },
			{ name: "ipad-820x1180", ...VIEWPORTS.ipad },
		]) {
			await page.setViewportSize({ width: vp.width, height: vp.height });
			await page.goto(`${localhostBase()}/#/a/${encodeURIComponent(authId)}`);
			const cur = topPage(page);
			await expect(cur.locator("[data-voice-tts]")).toBeVisible();
			await auditViewport(page, `${vp.name}-voice`, {
				width: vp.width,
				tolerance: 1,
				scheme: "light",
				errors,
			});
			await auditViewport(page, `${vp.name}-voice`, {
				width: vp.width,
				tolerance: 1,
				scheme: "dark",
				errors,
			});

			await page.goto(`${localhostBase()}/#/settings`);
			await expect(page.getByText("Speak replies aloud")).toBeVisible();
			await auditViewport(page, `${vp.name}-settings-voice`, {
				width: vp.width,
				tolerance: 1,
				scheme: "light",
				errors,
			});
			await auditViewport(page, `${vp.name}-settings-voice`, {
				width: vp.width,
				tolerance: 1,
				scheme: "dark",
				errors,
			});
		}
	});
});
