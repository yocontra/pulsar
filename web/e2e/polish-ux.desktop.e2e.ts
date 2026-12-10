import { agentId, expect, localhostBase, test } from "./fixtures.ts";
import {
	auditViewport,
	installMockSpeech,
	MOD,
	restoreMock,
	VIEWPORTS,
} from "./helpers.ts";
import {
	columnAlignmentFailures,
	siblingAlignmentFailures,
	untitledIconControls,
} from "./ui-audit.ts";

test.describe("Polish, shortcuts, deep links & voice (desktop)", () => {
	test.afterEach(async ({ request }) => {
		await restoreMock(request);
	});

	test("Welcome card, remappable shortcuts, F6 & Cmd+1..2 split focus across 1440x900 and 1280x800", async ({
		page,
		request,
	}) => {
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
		await auditViewport(page, "desktop-1440x900-welcome", {
			scheme: "light",
			contrastSelector: "[data-welcome-card] *",
		});
		await auditViewport(page, "desktop-1440x900-welcome", {
			scheme: "dark",
			contrastSelector: "[data-welcome-card] *",
		});
		await page.emulateMedia({ colorScheme: "light" });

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
		await auditViewport(page, "desktop-1440x900-shortcuts", {
			scheme: "light",
		});
		await auditViewport(page, "desktop-1440x900-shortcuts", {
			scheme: "dark",
		});
		await page.emulateMedia({ colorScheme: "light" });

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
	}) => {
		const authId = await agentId(request, "name=apparish-auth machine=studio");
		await page.setViewportSize(VIEWPORTS.desktop);
		await installMockSpeech(page);

		let autoSendCount = 0;
		page.on("request", (req) => {
			if (req.method() === "POST" && req.url().includes("/api/v1/send")) {
				autoSendCount++;
			}
		});

		const promptText = "Inspect failing CI check and propose a minimal diff";
		await page.goto(
			`${localhostBase()}/?prompt=${encodeURIComponent(promptText)}&agent=${encodeURIComponent(authId)}`,
		);

		const banner = page.locator("[data-deeplink-banner]");
		await expect(banner).toBeVisible();
		await expect(banner).toContainText("Prefilled from link");
		await expect(page.locator(".composer-input")).toHaveValue(promptText);
		expect(page.url()).not.toContain("prompt=");
		expect(autoSendCount).toBe(0);
		expect(
			await siblingAlignmentFailures(
				page,
				[".composer-deeplink", ".composer-deeplink-actions"],
				{ sameHeight: true },
			),
		).toEqual([]);

		await auditViewport(page, "desktop-1440x900-deeplink-voice", {
			scheme: "light",
			contrastSelector: "[data-deeplink-banner] *",
		});
		await auditViewport(page, "desktop-1440x900-deeplink-voice", {
			scheme: "dark",
			contrastSelector: "[data-deeplink-banner] *",
		});
		await page.emulateMedia({ colorScheme: "light" });

		await banner.getByRole("button", { name: "Clear" }).click();
		await expect(banner).toHaveCount(0);
		await expect(page.locator(".composer-input")).toHaveValue("");

		const ttsToggle = page.locator("[data-voice-tts]");
		await expect(ttsToggle).toBeVisible();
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
});
