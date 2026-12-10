import { mkdirSync } from "node:fs";
import type { APIRequestContext, Page } from "@playwright/test";
import { agentId, expect, localhostBase, test } from "./fixtures.ts";

const SHOTS =
	"/Users/contra/.gemini/antigravity-cli/brain/d11f3f3e-9472-437f-8445-59c8b80b98bf/scratch/m8-shots";
const H = { "X-Pulsar": "1" };

const top = (page: Page) =>
	page.locator("ion-nav > .ion-page:not(.ion-page-hidden)").last();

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

async function shotAndCheckOverflow(
	page: Page,
	width: number,
	name: string,
	scheme: "light" | "dark",
	errors: string[],
) {
	mkdirSync(SHOTS, { recursive: true });
	await page.emulateMedia({ colorScheme: scheme });
	const scrollWidth = await page.evaluate(
		() => document.documentElement.scrollWidth,
	);
	expect(scrollWidth).toBeLessThanOrEqual(width + 1);
	const before = errors.filter((e) =>
		/^Refused to apply a stylesheet/.test(e),
	).length;
	await page.screenshot({ path: `${SHOTS}/${name}-${scheme}.png` });
	let drop =
		errors.filter((e) => /^Refused to apply a stylesheet/.test(e)).length -
		before;
	for (let i = errors.length - 1; i >= 0 && drop > 0; i--) {
		if (/^Refused to apply a stylesheet/.test(errors[i] ?? "")) {
			errors.splice(i, 1);
			drop--;
		}
	}
}

async function installMockSpeech(page: Page) {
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
					return [{ voiceURI: "mock-en", name: "Mock English", lang: "en-US" }];
				},
				addEventListener() {},
				removeEventListener() {},
			},
		});
	});
}

test.describe("Milestone 8 Polish (Duo, iPhone 13 mini, iPad)", () => {
	test.afterEach(async ({ request }) => {
		await mockPost(request, "realtime", { action: "restore" });
	});

	test("safe prompt deep link + two-way voice on iPhone Duo unfolded (626x890)", async ({
		page,
		request,
		errors,
	}) => {
		const authId = await agentId(request, "name=apparish-auth machine=studio");
		await page.setViewportSize({ width: 626, height: 890 });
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

		const cur = top(page);
		const banner = cur.locator("[data-deeplink-banner]");
		await expect(banner).toBeVisible();
		await expect(cur.locator(".composer-input")).toHaveValue(promptText);
		expect(page.url()).not.toContain("prompt=");
		expect(autoSendCount).toBe(0);

		const ttsToggle = cur.locator("[data-voice-tts]");
		await expect(ttsToggle).toBeVisible();
		await shotAndCheckOverflow(
			page,
			626,
			"duo-626x890-deeplink-voice",
			"light",
			errors,
		);
		await shotAndCheckOverflow(
			page,
			626,
			"duo-626x890-deeplink-voice",
			"dark",
			errors,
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
	});

	test("renders cleanly with zero overflow across Duo cover (466), iPhone 13 mini (375), and iPad (820)", async ({
		page,
		request,
		errors,
	}) => {
		const authId = await agentId(request, "name=apparish-auth machine=studio");
		await installMockSpeech(page);

		for (const vp of [
			{ name: "duo-cover-466x678", width: 466, height: 678 },
			{ name: "mini-375x812", width: 375, height: 812 },
			{ name: "ipad-820x1180", width: 820, height: 1180 },
		]) {
			await page.setViewportSize({ width: vp.width, height: vp.height });
			await page.goto(`${localhostBase()}/#/a/${encodeURIComponent(authId)}`);
			const cur = top(page);
			await expect(cur.locator("[data-voice-tts]")).toBeVisible();
			await shotAndCheckOverflow(
				page,
				vp.width,
				`${vp.name}-voice`,
				"light",
				errors,
			);
			await shotAndCheckOverflow(
				page,
				vp.width,
				`${vp.name}-voice`,
				"dark",
				errors,
			);

			await page.goto(`${localhostBase()}/#/settings`);
			await expect(page.getByText("Speak replies aloud")).toBeVisible();
			await shotAndCheckOverflow(
				page,
				vp.width,
				`${vp.name}-settings-voice`,
				"light",
				errors,
			);
			await shotAndCheckOverflow(
				page,
				vp.width,
				`${vp.name}-settings-voice`,
				"dark",
				errors,
			);
		}
	});
});
