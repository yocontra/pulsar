import type {
	APIRequestContext,
	BrowserContext,
	Locator,
	Page,
} from "@playwright/test";
import {
	agentId,
	expect,
	localhostBase,
	ready,
	resetPasskeys,
	test,
	withPasskey,
} from "./fixtures.ts";
import { softAuthenticator } from "./soft-webauthn.ts";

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

export const isPhone = () =>
	/^(ios|android|mobile|.*-phone)$/.test(test.info().project.name);

export function skipWithoutWebAuthn(browserName: string) {
	test.skip(
		process.platform === "linux" && browserName === "webkit",
		"no WebAuthn in Linux WebKit",
	);
}

export const topPage = (page: Page) =>
	page.locator("ion-nav > .ion-page:not(.ion-page-hidden)").last();

export const activeRoot = (page: Page) => (isPhone() ? topPage(page) : page);

export function allow409(errors: string[]) {
	errors.splice(
		0,
		errors.length,
		...errors.filter((e) => !/status of 409/.test(e)),
	);
}

export async function apiGet<T = unknown>(
	request: APIRequestContext,
	path: string,
): Promise<T> {
	const res = await request.get(path, { headers: H });
	expect(res.ok()).toBe(true);
	return (await res.json()) as T;
}

export async function apiPost<T = unknown>(
	request: APIRequestContext,
	path: string,
	body: object = {},
): Promise<T> {
	const res = await request.post(path, { headers: H, data: body });
	expect(res.ok()).toBe(true);
	return (await res.json()) as T;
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

export async function mockJson<T = unknown>(
	request: APIRequestContext,
	path: string,
	body: object = {},
): Promise<T> {
	const res = await mockPost(request, path, body);
	return (await res.json()) as T;
}

export async function mockRealtime<T = { id: string; [key: string]: unknown }>(
	request: APIRequestContext,
	body: object,
): Promise<T> {
	return mockJson<T>(request, "realtime", body);
}

export async function restoreMock(request: APIRequestContext) {
	await mockPost(request, "realtime", { action: "restore" });
}

export async function withMockSession(page: Page, request: APIRequestContext) {
	await page.addInitScript(() => {
		(window as { __pulsarE2E?: object }).__pulsarE2E = {};
	});
	await ready(page);
	await setMockSession(page, request);
}

export async function setMockSession(page: Page, request: APIRequestContext) {
	const { token } = await mockJson<{ token: string }>(request, "session");
	await page.evaluate((t) => {
		(
			window as unknown as {
				__pulsarE2E: { setSessionToken: (token: string) => void };
			}
		).__pulsarE2E.setSessionToken(t);
	}, token);
}

export async function setupPasskey(
	page: Page,
	request: APIRequestContext,
	context: BrowserContext,
	opts: { mock?: boolean } = {},
) {
	await page.goto(`${localhostBase()}/`);
	await withPasskey(page, request, context, opts);
}

export async function setupPlatformPasskey(
	page: Page,
	request: APIRequestContext,
	context: BrowserContext,
) {
	if (isPhone()) {
		await resetPasskeys(request);
		await softAuthenticator(page);
	} else await setupPasskey(page, request, context);
}

export async function openAgent(
	page: Page,
	request: APIRequestContext,
	selector: string,
	opts: {
		route?: "a" | "file" | "approval";
		query?: string;
		ready?: boolean;
		session?: boolean;
		localhost?: boolean;
	} = {},
): Promise<string> {
	const id = await agentId(request, selector);
	const hash = `#/${opts.route ?? "a"}/${encodeURIComponent(id)}${opts.query ?? ""}`;
	if (opts.session) {
		await withMockSession(page, request);
		await page.evaluate((h) => {
			location.hash = h;
		}, hash);
		const composer = page.locator(".composer").last();
		await expect(composer.locator(".composer-input")).toBeVisible();
		await expect(composer).toHaveAttribute("data-attach", "ready");
	} else if (opts.ready) {
		await ready(page);
		await page.evaluate((h) => {
			location.hash = h;
		}, hash);
	} else {
		const prefix = opts.localhost ? `${localhostBase()}/` : "/";
		await page.goto(`${prefix}${hash}`);
	}
	return id;
}

export async function openComposer(
	page: Page,
	request: APIRequestContext,
	selector: string,
): Promise<Locator> {
	await openAgent(page, request, selector, { session: true });
	return page.locator(".composer").last();
}

export async function expectToast(
	page: Page,
	text: string | RegExp,
	opts?: { timeout?: number },
): Promise<Locator> {
	const toast = page.locator("[data-sonner-toast]").filter({ hasText: text });
	await expect(toast.first()).toBeVisible(opts);
	return toast.first();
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

export async function expectElementFits(el: Locator, tolerance = 1) {
	const fits = await el.evaluate(
		(node, tol) => node.scrollWidth <= node.clientWidth + tol,
		tolerance,
	);
	expect(fits).toBe(true);
}

export async function recordCopies(page: Page) {
	await page.addInitScript(() => {
		const w = window as unknown as { __copied: string[] };
		w.__copied = [];
		Object.defineProperty(navigator, "clipboard", {
			configurable: true,
			value: {
				writeText: async (t: string) => {
					w.__copied.push(t);
				},
			},
		});
	});
}

export const copies = (page: Page) =>
	page.evaluate(() => (window as unknown as { __copied: string[] }).__copied);

export const PNG = Buffer.from(
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
	"base64",
);

export async function plusMenu(page: Page, composer: Locator) {
	await composer.getByRole("button", { name: /^Message options/ }).click();
	const menu = page.getByRole("menu", { name: "Message options" });
	await expect(menu).toBeVisible();
	return menu;
}

const REFRESH =
	/^(refresh|reload|re-?fetch|check again|sync now|pull to refresh)\b/i;

export async function refreshControls(page: Page): Promise<string[]> {
	return page.evaluate((src) => {
		const re = new RegExp(src, "i");
		const icon = /\blucide-(refresh|rotate-c)/;
		const bad: string[] = [];
		// Home and Inbox have pull to refresh (web/DESIGN.md). They stay in the
		// DOM under a pushed page, so only the page on top counts.
		const top = [
			...document.querySelectorAll("ion-nav > .ion-page:not(.ion-page-hidden)"),
		].at(-1);
		if ((top ?? document).querySelector("ion-refresher"))
			bad.push("ion-refresher");
		const controls = document.querySelectorAll(
			'button, a[href], [role="button"], [role="menuitem"], [role="link"], ion-button, ion-item[button]',
		);
		for (const el of controls) {
			const labels = [
				el.getAttribute("aria-label"),
				el.getAttribute("title"),
				el.textContent,
			].map((l) => (l ?? "").trim());
			const hit = labels.find((l) => re.test(l));
			if (hit) bad.push(`label "${hit.slice(0, 60)}"`);
			for (const svg of el.querySelectorAll("svg"))
				if (icon.test(svg.getAttribute("class") ?? ""))
					bad.push(
						`icon ${svg.getAttribute("class")} in "${labels.join(" ").slice(0, 60)}"`,
					);
		}
		return bad;
	}, REFRESH.source);
}
