import { mkdirSync } from "node:fs";
import type { APIRequestContext, Page } from "@playwright/test";
import { expect, ready, test } from "./fixtures.ts";
import { contrastFailures } from "./ui-audit.ts";

export const H = { "X-Pulsar": "1" };
export const MOD = process.platform === "darwin" ? "Meta" : "Control";

export const VIEWPORTS = {
	desktop: { width: 1440, height: 900 },
	laptop: { width: 1280, height: 800 },
	compactDesktop: { width: 1180, height: 900 },
	ipad: { width: 820, height: 1180 },
	duoInner: { width: 626, height: 890 },
	duoCover: { width: 466, height: 678 },
	mini: { width: 375, height: 812 },
} as const;

export function skipWithoutWebAuthn(browserName: string) {
	test.skip(
		process.platform === "linux" && browserName === "webkit",
		"no WebAuthn in Linux WebKit",
	);
}

export const topPage = (page: Page) =>
	page.locator("ion-nav > .ion-page:not(.ion-page-hidden)").last();

export function allow409(errors: string[]) {
	errors.splice(
		0,
		errors.length,
		...errors.filter((e) => !/status of 409/.test(e)),
	);
}

export async function mockPost(
	request: APIRequestContext,
	path: string,
	body: object = {},
) {
	const res = await request.post(`/api/v1/__mock/${path}`, {
		headers: H,
		data: body,
	});
	expect(res.ok()).toBe(true);
	return res;
}

export async function restoreMock(request: APIRequestContext) {
	await mockPost(request, "realtime", { action: "restore" });
}

export async function withMockSession(page: Page, request: APIRequestContext) {
	await page.addInitScript(() => {
		(window as { __pulsarE2E?: object }).__pulsarE2E = {};
	});
	await ready(page);
	const res = await request.post("/api/v1/__mock/session", { headers: H });
	expect(res.ok()).toBe(true);
	const { token } = (await res.json()) as { token: string };
	await page.evaluate((t) => {
		(
			window as unknown as {
				__pulsarE2E: { setSessionToken: (token: string) => void };
			}
		).__pulsarE2E.setSessionToken(t);
	}, token);
}

export async function expectNoHorizontalOverflow(
	page: Page,
	maxWidth?: number,
	tolerance = 0,
) {
	const dims = await page.evaluate(() => ({
		scroll: document.documentElement.scrollWidth,
		client: document.documentElement.clientWidth,
	}));
	expect(dims.scroll).toBeLessThanOrEqual(
		(maxWidth ?? dims.client) + tolerance,
	);
}

export async function installMockSpeech(page: Page) {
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

export async function auditViewport(
	page: Page,
	name: string,
	opts: {
		width?: number;
		tolerance?: number;
		scheme?: "light" | "dark";
		errors?: string[];
		contrastSelector?: string;
	} = {},
) {
	if (opts.scheme) {
		await page.emulateMedia({ colorScheme: opts.scheme });
	}
	await expectNoHorizontalOverflow(page, opts.width, opts.tolerance ?? 0);
	if (opts.contrastSelector) {
		expect(await contrastFailures(page, opts.contrastSelector)).toEqual([]);
	}
	const shotsDir = process.env.PULSAR_E2E_SHOTS_DIR;
	if (!shotsDir) return;

	mkdirSync(shotsDir, { recursive: true });
	const errors = opts.errors;
	const before = errors
		? errors.filter((e) => /^Refused to apply a stylesheet/.test(e)).length
		: 0;
	const suffix = opts.scheme ? `-${opts.scheme}` : "";
	await page.screenshot({ path: `${shotsDir}/${name}${suffix}.png` });
	if (!errors) return;
	// WebKit screenshots inject Playwright's stylesheet, which CSP refuses.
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
