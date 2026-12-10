import { agentId, expect, localhostBase, test } from "./fixtures.ts";
import {
	activeRoot,
	auditSchemes,
	auditViewport,
	installMockSpeech,
	isPhone,
	MOD,
	restoreMock,
	topPage,
	VIEWPORTS,
} from "./helpers.ts";
import {
	columnAlignmentFailures,
	siblingAlignmentFailures,
	untitledIconControls,
} from "./ui-audit.ts";

test.describe("Polish, shortcuts, deep links & voice", () => {
	test.afterEach(async ({ request }) => {
		await restoreMock(request);
	});

	test("Welcome card, remappable shortcuts, F6 & Cmd+1..2 split focus across 1440x900 and 1280x800", async ({
		page,
		request,
	}) => {
		test.skip(isPhone(), "desktop only");
		const authId = await agentId(request, "name=apparish-auth machine=studio");
		await page.setViewportSize(VIEWPORTS.desktop);
		await page.goto(`${localhostBase()}/`);

		const welcome = page.locator("[data-welcome-card]");
		await expect(welcome).toBeVisible();
		await expect(welcome).toContainText("npx pulsar setup");
		await expect(
			welcome.getByRole("button", { name: "Start a session" }),
		).toBeVisible();
		expect(
			await columnAlignmentFailures(page, ".d-kpi-grid .d-kpi-sub", "top", 1.5),
		).toEqual([]);
		expect(
			await siblingAlignmentFailures(
				page,
				[".d-welcome-actions", ".d-welcome-cli", ".d-card-row.attn"],
				{ tolerance: 2 },
			),
		).toEqual([]);
		await auditSchemes(page, "desktop-1440x900-welcome", {
			contrastSelector: "[data-welcome-card] *",
			darkContrast: true,
		});

		await welcome.getByRole("button", { name: "Dismiss welcome card" }).click();
		await expect(welcome).toHaveCount(0);
		await page.reload();
		await expect(welcome).toHaveCount(0);

		await page.getByRole("button", { name: "Settings", exact: true }).click();
		await page.getByRole("button", { name: "Show welcome card" }).click();
		await page.getByRole("button", { name: "Close" }).click();
		await expect(welcome).toBeVisible();

		await welcome.getByRole("button", { name: "Keyboard shortcuts" }).click();
		const help = page.locator(".d-help");
		await expect(help).toBeVisible();
		expect(
			await columnAlignmentFailures(
				page,
				".d-help-group:first-child .d-help-keys .ds-kbd",
				"right",
				1.5,
			),
		).toEqual([]);
		await auditSchemes(page, "desktop-1440x900-shortcuts");

		await help.getByRole("button", { name: "Remap Broadcast" }).click();
		await expect(help.locator(".d-help-capture")).toBeVisible();
		await page.keyboard.press("Alt+Shift+KeyM");
		await expect(
			help.getByRole("button", { name: "Reset Broadcast shortcut" }),
		).toBeVisible();
		await help.getByRole("button", { name: "Close" }).click();

		await page.reload();
		await expect(welcome).toBeVisible();
		await page.keyboard.press("Alt+Shift+KeyM");
		await expect(page.locator("#bc-body")).toBeVisible();
		await page.keyboard.press("Escape");

		await page.keyboard.press("Shift+?");
		await expect(help).toBeVisible();
		await help.getByRole("button", { name: "Reset defaults" }).click();
		await expect(
			help.getByRole("button", { name: "Reset defaults" }),
		).toHaveCount(0);
		await help.getByRole("button", { name: "Close" }).click();

		await page.setViewportSize(VIEWPORTS.laptop);
		await page.goto(`${localhostBase()}/#/a/${encodeURIComponent(authId)}`);
		await expect(page.locator(".session-header h1")).toHaveText(
			"apparish-auth",
		);
		await page
			.locator(".session-header")
			.getByRole("button", { name: "Split" })
			.click();
		const panes = page.locator(".d-split-pane");
		await expect(panes).toHaveCount(2);

		await page.keyboard.press(`${MOD}+1`);
		await expect(panes.nth(0)).toHaveAttribute("aria-current", "true");
		await page.keyboard.press(`${MOD}+2`);
		await expect(panes.nth(1)).toHaveAttribute("aria-current", "true");

		await page.keyboard.press("F6");
		const activeInSidebar = await page.evaluate(() =>
			Boolean(document.activeElement?.closest(".d-side")),
		);
		expect(activeInSidebar).toBe(true);
		await page.keyboard.press("F6");
		await expect(panes.nth(0)).toHaveAttribute("aria-current", "true");
		await auditViewport(page, "desktop-1280x800-splits-focus", {
			scheme: "dark",
		});
		expect(await untitledIconControls(page)).toEqual([]);
	});

	test("Safe prompt deep link prefills without auto-sending and Two-Way Voice speaks cleaned replies", async ({
		page,
		request,
		errors,
	}) => {
		const phone = isPhone();
		const authId = await agentId(request, "name=apparish-auth machine=studio");
		const vp = phone ? VIEWPORTS.duoInner : VIEWPORTS.desktop;
		await page.setViewportSize(vp);
		await installMockSpeech(page);

		let autoSendCount = 0;
		page.on("request", (req) => {
			if (req.method() === "POST" && req.url().includes("/api/v1/send")) {
				autoSendCount++;
			}
		});

		const promptText = phone
			? "Check staged changes on auth"
			: "Inspect failing CI check and propose a minimal diff";
		await page.goto(
			`${localhostBase()}/?prompt=${encodeURIComponent(promptText)}&agent=${encodeURIComponent(authId)}`,
		);

		const cur = activeRoot(page);
		const banner = cur.locator("[data-deeplink-banner]");
		await expect(banner).toBeVisible();
		if (!phone) await expect(banner).toContainText("Prefilled from link");
		await expect(cur.locator(".composer-input")).toHaveValue(promptText);
		expect(page.url()).not.toContain("prompt=");
		expect(autoSendCount).toBe(0);
		if (!phone) {
			expect(
				await siblingAlignmentFailures(
					page,
					[".composer-deeplink", ".composer-deeplink-actions"],
					{ sameHeight: true },
				),
			).toEqual([]);
		}

		const ttsToggle = cur.locator("[data-voice-tts]");
		await expect(ttsToggle).toBeVisible();
		await auditSchemes(
			page,
			phone ? "duo-626x890-deeplink-voice" : "desktop-1440x900-deeplink-voice",
			phone
				? { width: vp.width, tolerance: 1, errors }
				: { contrastSelector: "[data-deeplink-banner] *", darkContrast: true },
		);

		if (phone) {
			await cur.getByRole("button", { name: "Read last reply" }).click();
			const spoken = await page.evaluate(
				() =>
					(window as unknown as { __spokenCalls: Array<{ text: string }> })
						.__spokenCalls,
			);
			expect(spoken.length).toBeGreaterThan(0);
			await banner.getByRole("button", { name: "Clear" }).click();
			await expect(banner).toHaveCount(0);
			return;
		}

		await banner.getByRole("button", { name: "Clear" }).click();
		await expect(banner).toHaveCount(0);
		await expect(page.locator(".composer-input")).toHaveValue("");

		await ttsToggle.click();
		await expect(ttsToggle).toHaveAttribute("aria-pressed", "true");

		const readBtn = page.getByRole("button", { name: "Read last reply" });
		await expect(readBtn).toBeVisible();
		await readBtn.click();
		const spoken = await page.evaluate(
			() =>
				(window as unknown as { __spokenCalls: Array<{ text: string }> })
					.__spokenCalls,
		);
		expect(spoken.length).toBeGreaterThan(0);
		expect(spoken[0]!.text.length).toBeGreaterThan(0);

		await page.getByRole("button", { name: "Stop speaking" }).click();
		await page.getByRole("button", { name: "Settings", exact: true }).click();
		await page
			.getByRole("navigation", { name: "Settings sections" })
			.getByRole("button", { name: "Voice" })
			.click();
		await expect(page.locator("#set-voice")).toBeVisible();
		await page.getByRole("button", { name: "Test voice" }).click();
		const afterTest = await page.evaluate(
			() =>
				(window as unknown as { __spokenCalls: Array<{ text: string }> })
					.__spokenCalls.length,
		);
		expect(afterTest).toBeGreaterThan(1);
		await auditViewport(page, "desktop-1440x900-voice-settings", {
			scheme: "dark",
		});
	});

	test("renders cleanly with zero overflow across Duo cover (466), iPhone 13 mini (375), and iPad (820)", async ({
		page,
		request,
		errors,
	}) => {
		test.skip(!isPhone(), "phone only");
		const authId = await agentId(request, "name=apparish-auth machine=studio");
		await installMockSpeech(page);

		for (const vp of [
			{ name: "duo-cover-466x678", ...VIEWPORTS.duoCover },
			{ name: "mini-375x812", ...VIEWPORTS.mini },
			{ name: "ipad-820x1180", ...VIEWPORTS.ipad },
		]) {
			await page.setViewportSize({ width: vp.width, height: vp.height });
			await page.goto(`${localhostBase()}/#/a/${encodeURIComponent(authId)}`);
			await expect(topPage(page).locator("[data-voice-tts]")).toBeVisible();
			await auditSchemes(page, `${vp.name}-voice`, {
				width: vp.width,
				tolerance: 1,
				errors,
			});

			await page.goto(`${localhostBase()}/#/settings`);
			await expect(page.getByText("Speak replies aloud")).toBeVisible();
			await auditSchemes(page, `${vp.name}-settings-voice`, {
				width: vp.width,
				tolerance: 1,
				errors,
			});
		}
	});
});
