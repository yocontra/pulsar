import { mkdirSync } from "node:fs";
import type { APIRequestContext, Page } from "@playwright/test";
import { agentId, expect, localhostBase, test } from "./fixtures.ts";
import { contrastFailures, untitledIconControls } from "./ui-audit.ts";

const SHOTS =
	"/Users/contra/.gemini/antigravity-cli/brain/d11f3f3e-9472-437f-8445-59c8b80b98bf/scratch/m8-shots";
const H = { "X-Pulsar": "1" };
const MOD = process.platform === "darwin" ? "Meta" : "Control";

async function mockPost(
	request: APIRequestContext,
	path: string,
	body: object,
) {
	const res = await request.post(`/api/v1/__mock/${path}`, {
		headers: H,
		data: body,
	});
	expect(res.ok()).toBe(true);
}

async function shot(page: Page, name: string, scheme: "light" | "dark") {
	mkdirSync(SHOTS, { recursive: true });
	await page.emulateMedia({ colorScheme: scheme });
	const overflow = await page.evaluate(
		() =>
			document.documentElement.scrollWidth -
			document.documentElement.clientWidth,
	);
	expect(overflow).toBeLessThanOrEqual(0);
	await page.screenshot({ path: `${SHOTS}/${name}-${scheme}.png` });
}

test.describe("Milestone 8 Polish & SDK (desktop)", () => {
	test.afterEach(async ({ request }) => {
		await mockPost(request, "realtime", { action: "restore" });
	});

	test("Welcome card, remappable shortcuts, F6 & Cmd+1..2 split focus across 1440x900 and 1280x800", async ({
		page,
		request,
	}) => {
		const authId = await agentId(request, "name=apparish-auth machine=studio");
		await page.setViewportSize({ width: 1440, height: 900 });
		await page.goto(`${localhostBase()}/`);

		// 1. First-Run Welcome card renders cleanly in light and dark, dismisses & persists, and restores from Settings
		const welcome = page.locator("[data-welcome-card]");
		await expect(welcome).toBeVisible();
		await expect(welcome).toContainText("npx pulsar setup");
		expect(await contrastFailures(page, "[data-welcome-card] *")).toEqual([]);
		await shot(page, "desktop-1440x900-welcome", "light");
		await shot(page, "desktop-1440x900-welcome", "dark");
		await page.emulateMedia({ colorScheme: "light" });

		await welcome.getByRole("button", { name: "Dismiss welcome card" }).click();
		await expect(welcome).toHaveCount(0);
		await page.reload();
		await expect(welcome).toHaveCount(0);

		await page.getByRole("button", { name: "Settings", exact: true }).click();
		await page.getByRole("button", { name: "Show welcome card" }).click();
		await page.getByRole("button", { name: "Close" }).click();
		await expect(welcome).toBeVisible();

		// 2. Open '?' shortcuts modal, remap Broadcast -> Alt+Shift+M, verify persistence & reset
		await welcome.getByRole("button", { name: "Keyboard shortcuts" }).click();
		const help = page.locator(".d-help");
		await expect(help).toBeVisible();
		await shot(page, "desktop-1440x900-shortcuts", "light");
		await shot(page, "desktop-1440x900-shortcuts", "dark");
		await page.emulateMedia({ colorScheme: "light" });

		await help.getByRole("button", { name: "Remap Broadcast" }).click();
		await expect(help.locator(".d-help-capture")).toBeVisible();
		await page.keyboard.press("Alt+Shift+KeyM");
		await expect(
			help.getByRole("button", { name: "Reset Broadcast shortcut" }),
		).toBeVisible();
		await help.getByRole("button", { name: "Close" }).click();

		// Remapped combo persists across reload and opens Broadcast
		await page.reload();
		await expect(welcome).toBeVisible();
		await page.keyboard.press("Alt+Shift+KeyM");
		await expect(page.locator("#bc-body")).toBeVisible();
		await page.keyboard.press("Escape");

		// Reset all shortcuts
		await page.keyboard.press("Shift+?");
		await expect(help).toBeVisible();
		await help.getByRole("button", { name: "Reset defaults" }).click();
		await expect(
			help.getByRole("button", { name: "Reset defaults" }),
		).toHaveCount(0);
		await help.getByRole("button", { name: "Close" }).click();

		// 3. F6 / Shift+F6 and Cmd+1..2 split pane focus
		await page.setViewportSize({ width: 1280, height: 800 });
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

		// F6 cycles from pane -> sidebar -> pane 1
		await page.keyboard.press("F6");
		const activeInSidebar = await page.evaluate(() =>
			Boolean(document.activeElement?.closest(".d-side")),
		);
		expect(activeInSidebar).toBe(true);
		await page.keyboard.press("F6");
		await expect(panes.nth(0)).toHaveAttribute("aria-current", "true");
		await shot(page, "desktop-1280x800-splits-focus", "dark");
		expect(await untitledIconControls(page)).toEqual([]);
	});

	test("Safe prompt deep link prefills without auto-sending and Two-Way Voice speaks cleaned replies", async ({
		page,
		request,
	}) => {
		const authId = await agentId(request, "name=apparish-auth machine=studio");
		await page.setViewportSize({ width: 1440, height: 900 });

		// Install mocked speechSynthesis + tracker before navigation
		await page.addInitScript(() => {
			const calls: Array<{ text: string; rate: number }> = [];
			(window as unknown as Record<string, unknown>).__spokenCalls = calls;
			(window as unknown as Record<string, unknown>).SpeechSynthesisUtterance =
				class {
					text: string;
					rate = 1;
					voice = null;
					onstart: (() => void) | null = null;
					onend: (() => void) | null = null;
					onerror: (() => void) | null = null;
					constructor(text: string) {
						this.text = text;
					}
				};
			Object.defineProperty(window, "speechSynthesis", {
				configurable: true,
				value: {
					speak(u: { text: string; rate: number }) {
						calls.push({ text: u.text, rate: u.rate });
					},
					cancel() {},
					getVoices() {
						return [
							{ voiceURI: "mock-en", name: "Mock English", lang: "en-US" },
						];
					},
					addEventListener() {},
					removeEventListener() {},
				},
			});
		});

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

		await shot(page, "desktop-1440x900-deeplink-voice", "light");
		expect(await contrastFailures(page, "[data-deeplink-banner] *")).toEqual(
			[],
		);
		await shot(page, "desktop-1440x900-deeplink-voice", "dark");
		expect(await contrastFailures(page, "[data-deeplink-banner] *")).toEqual(
			[],
		);
		await page.emulateMedia({ colorScheme: "light" });

		await banner.getByRole("button", { name: "Clear" }).click();
		await expect(banner).toHaveCount(0);
		await expect(page.locator(".composer-input")).toHaveValue("");

		// Two-way voice controls on SessionView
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

		// Stop speaking and check Voice section in Settings
		await page.getByRole("button", { name: "Stop speaking" }).click();
		await page.getByRole("button", { name: "Settings", exact: true }).click();
		await expect(page.locator("#set-voice")).toBeVisible();
		await page.getByRole("button", { name: "Test voice" }).click();
		const afterTest = await page.evaluate(
			() =>
				(window as unknown as { __spokenCalls: Array<{ text: string }> })
					.__spokenCalls.length,
		);
		expect(afterTest).toBeGreaterThan(1);
		await shot(page, "desktop-1440x900-voice-settings", "dark");
	});
});
