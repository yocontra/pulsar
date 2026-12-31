import type { Browser } from "@e2e-dev/web";
import { type APIRequest, expect, type Locator, type Screen } from "e2e";
import {
	agentId,
	allowError,
	localhostBase,
	ready,
	withPasskey,
} from "./fixtures.ts";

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

export async function isPhone(browser: Browser): Promise<boolean> {
	return browser.evaluate<boolean>(() => window.innerWidth < 768);
}

export const topPage = (browser: Browser) =>
	browser.locator("ion-nav > .ion-page:not(.ion-page-hidden)").last();

export const activeRoot = async (browser: Browser) =>
	(await isPhone(browser)) ? topPage(browser) : browser.locator("body");

export function allow409(errors: string[]) {
	allowError(errors, /status of 409|\b409\b/);
}

export const isOk = (r: { status: number }) =>
	r.status >= 200 && r.status < 300;

export async function apiGet<T = unknown>(
	request: APIRequest,
	path: string,
): Promise<T> {
	const res = await request.get(path, { headers: H });
	expect(res).toBeOK();
	return (await res.json()) as T;
}

export async function apiPost<T = unknown>(
	request: APIRequest,
	path: string,
	body: object = {},
): Promise<T> {
	const res = await request.post(path, { headers: H, json: body });
	expect(res).toBeOK();
	return (await res.json()) as T;
}

export async function mockPost(
	request: APIRequest,
	path: string,
	body: object = {},
) {
	const res = await request.post(`/api/v1/__mock/${path}`, {
		headers: H,
		json: body,
	});
	expect(res).toBeOK();
	return res;
}

export async function mockJson<T = unknown>(
	request: APIRequest,
	path: string,
	body: object = {},
): Promise<T> {
	const res = await mockPost(request, path, body);
	return (await res.json()) as T;
}

export async function mockRealtime<T = { id: string; [key: string]: unknown }>(
	request: APIRequest,
	body: object,
): Promise<T> {
	return mockJson<T>(request, "realtime", body);
}

export async function restoreMock(request: APIRequest) {
	await mockPost(request, "realtime", { action: "restore" });
}

export async function withMockSession(browser: Browser, request: APIRequest) {
	await browser.addInitScript(() => {
		(window as { __pulsarE2E?: object }).__pulsarE2E = {};
	});
	await ready(browser);
	await setMockSession(browser, request);
}

export async function setMockSession(browser: Browser, _request: APIRequest) {
	// Fetch inside the browser so the session binds to the browser's device UA (e.g. phone vs desktop).
	await browser.evaluate(async () => {
		const res = await fetch("/api/v1/__mock/session", {
			method: "POST",
			headers: { "X-Pulsar": "1", "Content-Type": "application/json" },
			body: "{}",
		});
		if (!res.ok) throw new Error(`mock session failed: HTTP ${res.status}`);
		const { token } = (await res.json()) as { token: string };
		(
			window as unknown as {
				__pulsarE2E: { setSessionToken: (token: string) => void };
			}
		).__pulsarE2E.setSessionToken(token);
		return null;
	});
}

export async function setupPasskey(
	browser: Browser,
	request: APIRequest,
	baseUrl: string,
	opts: { mock?: boolean } = {},
) {
	await browser.goto(`${localhostBase(baseUrl)}/`);
	await withPasskey(browser, request, opts);
}

export async function setupPlatformPasskey(
	browser: Browser,
	request: APIRequest,
	baseUrl: string,
) {
	await setupPasskey(browser, request, baseUrl);
}

export async function openAgent(
	browser: Browser,
	request: APIRequest,
	selector: string,
	opts: {
		route?: "a" | "file" | "approval";
		query?: string;
		ready?: boolean;
		session?: boolean;
		localhost?: boolean;
		baseUrl?: string;
	} = {},
): Promise<string> {
	const id = await agentId(request, selector);
	const hash = `#/${opts.route ?? "a"}/${encodeURIComponent(id)}${opts.query ?? ""}`;
	if (opts.session) {
		await withMockSession(browser, request);
		await browser.evaluate((h) => {
			location.hash = h;
			return null;
		}, hash);
		const composer = browser.locator(".composer").last();
		await expect(browser.locator(".composer-input").last()).toBeVisible();
		await expect(composer).toHaveAttribute("data-attach", "ready");
	} else if (opts.ready) {
		await ready(browser);
		await browser.evaluate((h) => {
			location.hash = h;
			return null;
		}, hash);
	} else {
		const prefix =
			opts.localhost && opts.baseUrl ? `${localhostBase(opts.baseUrl)}/` : "/";
		await browser.goto(`${prefix}${hash}`);
	}
	return id;
}

export async function openComposer(
	browser: Browser,
	request: APIRequest,
	selector: string,
): Promise<Locator> {
	await openAgent(browser, request, selector, { session: true });
	return browser.locator(".composer").last();
}

export async function expectToast(
	browser: Browser,
	text: string | RegExp,
	opts?: { timeout?: number },
): Promise<Locator> {
	const toast = browser
		.locator("[data-sonner-toast]")
		.filter({ hasText: text });
	await expect(toast.first()).toBeVisible(opts);
	return toast.first();
}

export async function expectNoHorizontalOverflow(
	browser: Browser,
	maxWidth?: number,
	tolerance = 0,
) {
	const dims = await browser.evaluate<{ scroll: number; client: number }>(
		() => ({
			scroll: document.documentElement.scrollWidth,
			client: document.documentElement.clientWidth,
		}),
	);
	expect(dims.scroll).toBeLessThanOrEqual(
		(maxWidth ?? dims.client) + tolerance,
	);
}

export async function expectElementFits(
	browser: Browser,
	selector: string,
	tolerance = 1,
) {
	const fits = await browser.evaluate<
		boolean,
		{ selector: string; tolerance: number }
	>(
		({ selector: sel, tolerance: tol }) => {
			const node = document.querySelector(sel);
			return !!node && node.scrollWidth <= node.clientWidth + tol;
		},
		{ selector, tolerance },
	);
	expect(fits).toBe(true);
}

export async function recordCopies(browser: Browser) {
	await browser.addInitScript(() => {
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

export const copies = (browser: Browser) =>
	browser.evaluate<string[]>(
		() => (window as unknown as { __copied: string[] }).__copied,
	);

export async function settled(browser: Browser) {
	let [last, stable] = [-1, Date.now()];
	for (const end = Date.now() + 10_000; Date.now() < end; ) {
		const n = await browser.evaluate<number>(
			() =>
				performance
					.getEntriesByType("resource")
					.filter((e) => !/\/api\//.test(e.name)).length,
		);
		if (n !== last) {
			last = n;
			stable = Date.now();
		} else if (Date.now() - stable >= 600) return;
		await new Promise((r) => setTimeout(r, 100));
	}
}

export const PNG = Buffer.from(
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
	"base64",
);

export async function plusMenu(screen: Screen, composer: Locator) {
	await composer.getByRole("button", { name: /^Message options/ }).click();
	const menu = screen.getByRole("menu", { name: "Message options" });
	await expect(menu).toBeVisible();
	return menu;
}

const REFRESH =
	/^(refresh|reload|re-?fetch|check again|sync now|pull to refresh)\b/i;

export async function refreshControls(browser: Browser): Promise<string[]> {
	return browser.evaluate<string[], string>((src) => {
		const re = new RegExp(src, "i");
		const icon = /\blucide-(refresh|rotate-c)/;
		const bad: string[] = [];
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
