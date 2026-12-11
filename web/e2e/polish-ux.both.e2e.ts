import { agentId, expect, localhostBase, test } from "./fixtures.ts";
import {
	activeRoot,
	auditSchemes,
	auditViewport,
	installMockSpeech,
	isPhone,
	MOD,
	restoreMock,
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

	test("Welcome card, remappable shortcuts, F6 & Cmd+1..2 split focus", async ({
		page,
		request,
	}) => {
		test.skip(isPhone(), "desktop only");
		const authId = await agentId(request, "name=apparish-auth machine=studio");
		await page.setViewportSize(VIEWPORTS.desktop);
		await page.goto(`${localhostBase()}/`);
		const welcome = page.locator("[data-welcome-card]");
		await expect(welcome).toContainText("npx pulsar setup");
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
		await page.getByRole("button", { name: "Settings", exact: true }).click();
		await page.getByRole("button", { name: "Show welcome card" }).click();
		await page.getByRole("button", { name: "Close" }).click();
		await expect(welcome).toBeVisible();

		await welcome.getByRole("button", { name: "Keyboard shortcuts" }).click();
		const help = page.locator(".d-help");
		await help.getByRole("button", { name: "Remap Broadcast" }).click();
		await page.keyboard.press("Alt+Shift+KeyM");
		await help.getByRole("button", { name: "Close" }).click();
		await page.reload();
		await page.keyboard.press("Alt+Shift+KeyM");
		await expect(page.locator("#bc-body")).toBeVisible();
		await page.keyboard.press("Escape");
		await page.keyboard.press("Shift+?");
		await help.getByRole("button", { name: "Reset defaults" }).click();
		await help.getByRole("button", { name: "Close" }).click();

		await page.setViewportSize(VIEWPORTS.laptop);
		await page.goto(`${localhostBase()}/#/a/${encodeURIComponent(authId)}`);
		await page
			.locator(".session-header")
			.getByRole("button", { name: "Split" })
			.click();
		const panes = page.locator(".d-split-pane");
		await page.keyboard.press(`${MOD}+2`);
		await expect(panes.nth(1)).toHaveAttribute("aria-current", "true");
		await page.keyboard.press("F6");
		expect(
			await page.evaluate(() =>
				Boolean(document.activeElement?.closest(".d-side")),
			),
		).toBe(true);
		await auditViewport(page, "desktop-1280x800-splits-focus", {
			scheme: "dark",
		});
		expect(await untitledIconControls(page)).toEqual([]);
	});

	test("Safe prompt deep link prefills without auto-sending and Two-Way Voice speaks", async ({
		page,
		request,
		errors,
	}) => {
		const phone = isPhone();
		const authId = await agentId(request, "name=apparish-auth machine=studio");
		const vp = phone ? VIEWPORTS.mini : VIEWPORTS.desktop;
		await page.setViewportSize(vp);
		await installMockSpeech(page);
		let autoSendCount = 0;
		page.on("request", (req) => {
			if (req.method() === "POST" && req.url().includes("/api/v1/send"))
				autoSendCount++;
		});
		const promptText = "Check staged changes on auth";
		await page.goto(
			`${localhostBase()}/?prompt=${encodeURIComponent(promptText)}&agent=${encodeURIComponent(authId)}`,
		);
		const cur = activeRoot(page);
		const banner = cur.locator("[data-deeplink-banner]");
		await expect(banner).toBeVisible();
		await expect(cur.locator(".composer-input")).toHaveValue(promptText);
		expect(autoSendCount).toBe(0);

		const ttsToggle = cur.locator("[data-voice-tts]");
		await expect(ttsToggle).toBeVisible();
		await auditSchemes(
			page,
			phone ? "mini-375x812-voice" : "desktop-1440x900-deeplink-voice",
			phone
				? { width: vp.width, tolerance: 1, errors }
				: { contrastSelector: "[data-deeplink-banner] *", darkContrast: true },
		);
		await cur.getByRole("button", { name: "Read last reply" }).click();
		const spoken = await page.evaluate(
			() =>
				(window as unknown as { __spokenCalls: Array<{ text: string }> })
					.__spokenCalls,
		);
		expect(spoken.length).toBeGreaterThan(0);
		await banner.getByRole("button", { name: "Clear" }).click();
		await expect(banner).toHaveCount(0);
		if (!phone) {
			await ttsToggle.click();
			await expect(ttsToggle).toHaveAttribute("aria-pressed", "true");
			await page.getByRole("button", { name: "Settings", exact: true }).click();
			await page
				.getByRole("navigation", { name: "Settings sections" })
				.getByRole("button", { name: "Voice" })
				.click();
			await page.getByRole("button", { name: "Test voice" }).click();
		}
	});
});
