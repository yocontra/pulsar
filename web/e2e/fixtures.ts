import { type Browser, test as base } from "@e2e-dev/web";
import { type APIRequest, expect, type Screen } from "e2e";
import type mockConfig from "../../e2e.config.ts";
import type { MockServiceValue } from "./services.ts";
import { softAuthenticator } from "./soft-webauthn.ts";

const errorFilters = new WeakMap<string[], RegExp[]>();

export function allowError(errors: string[], pattern: RegExp) {
	const list = errorFilters.get(errors) ?? [];
	list.push(pattern);
	errorFilters.set(errors, list);
}

export function initErrorFilter(errors: string[]) {
	errorFilters.set(errors, []);
}

export function filterErrors(errors: string[], pageErrors: string[]): string[] {
	const filters = errorFilters.get(errors) ?? [];
	return [...errors, ...pageErrors].filter(
		(e) => !filters.some((f) => f.test(e)),
	);
}

export async function installErrorCapture(browser: Browser) {
	await browser.addInitScript(() => {
		const w = window as unknown as {
			__pulsarE2EErrors?: string[];
			__pulsarE2EErrorHooked?: boolean;
		};
		if (w.__pulsarE2EErrorHooked) return;
		w.__pulsarE2EErrorHooked = true;
		const key = "__pulsarE2EErrors";
		const read = (): string[] => {
			if (!Array.isArray(w[key])) w[key] = [];
			return w[key]!;
		};
		const push = (msg: string) => {
			if (/Viewport argument key "interactive-widget"/.test(msg)) return;
			read().push(msg);
		};
		const origError = console.error.bind(console);
		console.error = (...args: unknown[]) => {
			const text = args
				.map((a) => (typeof a === "string" ? a : String(a)))
				.join(" ");
			push(text);
			origError(...args);
		};
		window.addEventListener("error", (ev) => {
			push(ev.message || String(ev.error ?? "error"));
		});
		window.addEventListener("unhandledrejection", (ev) => {
			push(String(ev.reason ?? "unhandledrejection"));
		});
		document.addEventListener(
			"securitypolicyviolation",
			(e) => {
				if (
					/^style-src-(attr|elem)$/.test(e.violatedDirective) &&
					/\/(mermaid|d3-|cytoscape|purify)[^/]*\.js$/.test(e.sourceFile) &&
					!(e.target instanceof Element && e.target.isConnected)
				)
					return;
				push(
					`CSP violation: ${e.violatedDirective} blocked ${e.blockedURI} (${e.sourceFile})`,
				);
			},
			true,
		);
	});
}

export async function drainPageErrors(browser: Browser): Promise<string[]> {
	try {
		const list = await browser.evaluate<string[]>(() => {
			const w = window as unknown as { __pulsarE2EErrors?: string[] };
			return Array.isArray(w.__pulsarE2EErrors) ? [...w.__pulsarE2EErrors] : [];
		});
		return Array.isArray(list) ? list : [];
	} catch {
		return [];
	}
}

export async function bypassBootstrap(browser: Browser) {
	await browser.route("**/api/v1/bootstrap*", (r) =>
		r.fulfill({ status: 204, body: "" }),
	);
}

const cleanServerFixture = [
	async (
		{ services }: { services: { mock?: MockServiceValue } },
		use: (v: undefined) => Promise<void>,
	) => {
		if (services.mock) await services.mock.resetIfDirty();
		await use(undefined);
	},
	{ auto: true },
] as const;

const swGateFixture = [
	async (
		{ browser }: { browser: Browser },
		use: (v: undefined) => Promise<void>,
	) => {
		await browser.addInitScript(() => {
			try {
				const sw = navigator.serviceWorker;
				if (sw) sw.register = () => new Promise(() => {});
			} catch {}
		});
		await use(undefined);
	},
	{ auto: true },
] as const;

const sendGateFixture = [
	async (
		{ browser }: { browser: Browser },
		use: (v: undefined) => Promise<void>,
	) => {
		await browser.addInitScript(() => {
			try {
				sessionStorage.setItem("pulsar.sendUnproven", "1");
			} catch {}
		});
		await use(undefined);
	},
	{ auto: true },
] as const;

export const errorsFixture = [
	async (
		{ browser }: { browser: Browser },
		use: (v: string[]) => Promise<void>,
	) => {
		const errors: string[] = [];
		initErrorFilter(errors);
		await installErrorCapture(browser);
		const unsubDialog = await browser.onDialog(async (d) => {
			errors.push(`dialog: ${d.message}`);
			await d.dismiss();
		});
		try {
			await use(errors);
			const remaining = filterErrors(errors, await drainPageErrors(browser));
			expect(remaining, "console errors / CSP violations / dialogs").toEqual(
				[],
			);
		} finally {
			await unsubDialog().catch(() => {});
			await browser.unrouteAll().catch(() => {});
		}
	},
	{ auto: true },
] as const;

export const test = base.extend<
	{
		errors: string[];
		cleanServer: undefined;
		swGate: undefined;
		sendGate: undefined;
	},
	{},
	typeof mockConfig
>({
	cleanServer: cleanServerFixture,
	swGate: swGateFixture,
	sendGate: sendGateFixture,
	errors: errorsFixture,
});

export const testWithSw = base.extend<
	{ errors: string[]; cleanServer: undefined; sendGate: undefined },
	{},
	typeof mockConfig
>({
	cleanServer: cleanServerFixture,
	sendGate: sendGateFixture,
	errors: errorsFixture,
});

export const testProveSends = base.extend<
	{ errors: string[]; cleanServer: undefined; swGate: undefined },
	{},
	typeof mockConfig
>({
	cleanServer: cleanServerFixture,
	swGate: swGateFixture,
	errors: errorsFixture,
});

export const describe = test.describe;
export { expect };

export async function agentId(
	request: APIRequest,
	selector: string,
): Promise<string> {
	const res = await request.get(
		`/api/v1/agents?selector=${encodeURIComponent(selector)}&limit=1`,
		{ headers: { "X-Pulsar": "1" } },
	);
	const body = (await res.json()) as { items: { id: string }[] };
	const id = body.items[0]?.id;
	if (!id) throw new Error(`no agent for ${selector}`);
	return id;
}

export async function openHeaderDetails(browser: Browser) {
	const button = browser
		.locator(".session-header")
		.first()
		.getByRole("button", { name: "Details" });
	if ((await button.getAttribute("aria-expanded")) !== "true")
		await button.click();
}

export async function ready(browser: Browser, _screen?: Screen) {
	await browser.goto("/");
	await expect(
		browser
			.locator('[data-node="m:studio"], [data-testid="wall-tile"]')
			.first(),
	).toBeVisible();
	await expect(browser.locator(".p-search-plain")).toHaveCount(0);
}

export async function withPasskey(
	browser: Browser,
	request: APIRequest,
	opts: { mock?: boolean } = {},
) {
	if (opts.mock !== false) await resetPasskeys(request);
	await softAuthenticator(browser);
	await browser.reload();
	await registerPasskey(browser);
}

export async function registerPasskey(browser: Browser) {
	const ok = await browser.evaluate<boolean>(async () => {
		const b64 = (s: string) =>
			Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), (c) =>
				c.charCodeAt(0),
			);
		const enc = (b: ArrayBuffer) =>
			btoa(String.fromCharCode(...new Uint8Array(b)))
				.replace(/\+/g, "-")
				.replace(/\//g, "_")
				.replace(/=+$/, "");
		const h = { "X-Pulsar": "1", "Content-Type": "application/json" };
		const o = await (
			await fetch("/api/v1/passkeys/register/options", {
				method: "POST",
				headers: h,
				body: JSON.stringify({ label: "Mac" }),
			})
		).json();
		const opts = o.options;
		const cred = (await navigator.credentials.create({
			publicKey: {
				...opts,
				challenge: b64(opts.challenge),
				user: { ...opts.user, id: b64(opts.user.id) },
				excludeCredentials: (opts.excludeCredentials ?? []).map(
					(c: { id: string }) => ({ ...c, id: b64(c.id) }),
				),
			},
		})) as PublicKeyCredential;
		const r = cred.response as AuthenticatorAttestationResponse;
		const res = await fetch("/api/v1/passkeys/register/verify", {
			method: "POST",
			headers: h,
			body: JSON.stringify({
				response: {
					id: cred.id,
					rawId: enc(cred.rawId),
					type: cred.type,
					clientExtensionResults: {},
					response: {
						clientDataJSON: enc(r.clientDataJSON),
						attestationObject: enc(r.attestationObject),
						transports: r.getTransports?.() ?? ["internal"],
					},
				},
			}),
		});
		if (res.ok) localStorage.setItem("pulsar.passkey", "1");
		return res.ok;
	});
	expect(ok).toBe(true);
}

export async function proveInSheet(screen: Screen) {
	const sheet = screen.getByRole("dialog", { name: "Confirm it's you" });
	await expect(sheet).toBeVisible();
	await sheet.getByRole("button", { name: /^Prove with/ }).click();
	await expect(sheet).toHaveCount(0);
}

export function localhostBase(baseUrl: string) {
	return baseUrl.replace("127.0.0.1", "localhost");
}

export async function resetPasskeys(request: APIRequest) {
	await request.post("/api/v1/__mock/reset-passkeys", {
		headers: { "X-Pulsar": "1" },
	});
}

export async function scrollConversationUp(
	browser: Browser,
	selector: string,
	by: number | "top",
) {
	await browser.evaluate(
		({ selector, by }) => {
			const s = document.querySelector(selector);
			if (!s) return null;
			s.dispatchEvent(new WheelEvent("wheel", { deltaY: -100, bubbles: true }));
			s.scrollTop = by === "top" ? 0 : Math.max(0, s.scrollTop - by);
			return null;
		},
		{ selector, by },
	);
}
