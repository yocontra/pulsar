import {
	type APIRequestContext,
	test as base,
	expect,
	type Locator,
	type Page,
} from "@playwright/test";
import { type E2EWorkerOptions, serverDirty, startServer } from "./infra.ts";

export const test = base.extend<
	{ errors: string[]; proveSends: boolean; cleanServer: undefined },
	E2EWorkerOptions & { serverProcess: (() => Promise<void>) | undefined }
>({
	server: [null, { scope: "worker", option: true }],
	serverProcess: [
		async ({ server }, use, workerInfo) => {
			if (!server) return use(undefined);
			const start = () => startServer(server, workerInfo.workerIndex);
			let stop = await start();
			try {
				await use(async () => {
					await stop();
					stop = await start();
				});
			} finally {
				await stop();
			}
		},
		{ scope: "worker", auto: true, timeout: 60_000 },
	],
	// Each test gets a mock server without the changes of earlier tests, so the
	// result does not depend on the order or on the CI shard.
	cleanServer: [
		async ({ server, serverProcess }, use) => {
			if (server?.name === "mock" && (await serverDirty(server)))
				await serverProcess?.();
			await use(undefined);
		},
		{ auto: true, timeout: 60_000 },
	],
	proveSends: [false, { option: true }],
	page: async ({ page, proveSends, cleanServer: _ }, use) => {
		if (!proveSends)
			await page.addInitScript(() => {
				try {
					sessionStorage.setItem("pulsar.sendUnproven", "1");
				} catch {}
			});
		const origRoute = page.route.bind(page);
		let bootstrapBypassed = false;
		let explicitBootstrap = false;
		page.route = (async (
			url: Parameters<typeof page.route>[0],
			handler: Parameters<typeof page.route>[1],
			options?: Parameters<typeof page.route>[2],
		) => {
			if (typeof url === "string" && url.includes("bootstrap")) {
				explicitBootstrap = true;
			} else if (url instanceof RegExp && url.test("/api/v1/bootstrap")) {
				explicitBootstrap = true;
			}
			const touchesBootPart =
				typeof url === "string"
					? /api\/v1\/(hello|tree|attention|recent)|\*\/api\/v1\/\*/.test(url)
					: url instanceof RegExp
						? ["hello", "tree", "attention", "recent"].some((p) =>
								url.test(`/api/v1/${p}`),
							)
						: false;
			if (touchesBootPart && !bootstrapBypassed && !explicitBootstrap) {
				bootstrapBypassed = true;
				await origRoute("**/api/v1/bootstrap*", (r) =>
					r.fulfill({ status: 204, body: "" }),
				);
			}
			return origRoute(url, handler, options);
		}) as typeof page.route;
		await use(page);
	},
	errors: [
		async ({ page, browserName }, use) => {
			const errors: string[] = [];
			const webkit = browserName === "webkit";
			let mermaidStyleEvents = 0;
			if (webkit) {
				await page.exposeFunction("__pulsarMermaidStyle", () => {
					mermaidStyleEvents++;
				});
				await page.addInitScript(() => {
					document.addEventListener(
						"securitypolicyviolation",
						(e) => {
							if (!/^style-src-(attr|elem)$/.test(e.violatedDirective)) return;
							if (
								!/\/(mermaid|d3-|cytoscape|purify)[^/]*\.js$/.test(e.sourceFile)
							)
								return;
							if (e.target instanceof Element && e.target.isConnected) return;
							void (
								window as unknown as {
									__pulsarMermaidStyle: () => Promise<void>;
								}
							).__pulsarMermaidStyle();
						},
						true,
					);
				});
			}
			const cancelledFetch = (text: string) =>
				/\/api\/(v1|plugins)\/\S* due to access control checks\.$/.test(text) &&
				text.includes(new URL(page.url()).host);
			page.on("console", (m) => {
				if (m.type() !== "error") return;
				const url = m.location().url;
				if (
					process.env.PULSAR_BLOCK_SHOTS &&
					/^Refused to apply a stylesheet/.test(m.text())
				)
					return;
				if (/Viewport argument key "interactive-widget"/.test(m.text())) return;
				if (cancelledFetch(m.text())) return;
				if (
					/Content Security Policy/.test(m.text()) &&
					/\/(mermaid|d3-|cytoscape)[^/]*\.js/.test(url)
				)
					return;
				errors.push(m.text());
			});
			page.on("pageerror", (e) => {
				if (
					e.name.startsWith("Fetch API cannot load") &&
					cancelledFetch(`${e.name}:${e.message}`)
				)
					return;
				errors.push(e.message);
			});
			page.on("dialog", (d) => {
				errors.push(`dialog: ${d.message()}`);
				void d.dismiss();
			});
			try {
				await use(errors);
				if (webkit) {
					await page
						.evaluate(() => new Promise((r) => setTimeout(r, 0)))
						.catch(() => {});
					for (let i = errors.length - 1; i >= 0 && mermaidStyleEvents > 0; i--)
						if (/^Refused to apply a stylesheet/.test(errors[i] ?? "")) {
							errors.splice(i, 1);
							mermaidStyleEvents--;
						}
				}
				expect(errors, "console errors / CSP violations / dialogs").toEqual([]);
			} finally {
				await page.unrouteAll({ behavior: "ignoreErrors" }).catch(() => {});
			}
		},
		{ auto: true },
	],
});

export { expect };

export async function agentId(
	request: APIRequestContext,
	selector: string,
): Promise<string> {
	const res = await request.get(
		`/api/v1/agents?selector=${encodeURIComponent(selector)}&limit=1`,
		{
			headers: { "X-Pulsar": "1" },
		},
	);
	const body = (await res.json()) as { items: { id: string }[] };
	const id = body.items[0]?.id;
	if (!id) throw new Error(`no agent for ${selector}`);
	return id;
}

/** Desktop: open the Details panel of the session header (issue, context, cost). */
export async function openHeaderDetails(page: Page) {
	const button = page
		.locator(".session-header")
		.first()
		.getByRole("button", { name: "Details" });
	if ((await button.getAttribute("aria-expanded")) !== "true")
		await button.click();
}

export async function ready(page: Page) {
	await page.goto("/");
	await expect(
		page.locator('[data-node="m:studio"], [data-testid="wall-tile"]').first(),
	).toBeVisible();
	await expect(page.locator(".p-search-plain")).toHaveCount(0);
}

export async function withPasskey(
	page: Page,
	request: APIRequestContext,
	context: import("@playwright/test").BrowserContext,
	opts: { mock?: boolean } = {},
) {
	if (opts.mock !== false) await resetPasskeys(request);
	await addAuthenticator(page, context);
	await registerPasskey(page);
}

export async function registerPasskey(page: Page) {
	const ok = await page.evaluate(async () => {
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

export async function addAuthenticator(
	page: Page,
	context: import("@playwright/test").BrowserContext,
) {
	const cdp = await context.newCDPSession(page);
	await cdp.send("WebAuthn.enable");
	const { authenticatorId } = await cdp.send(
		"WebAuthn.addVirtualAuthenticator",
		{
			options: {
				protocol: "ctap2",
				transport: "internal",
				hasUserVerification: true,
				isUserVerified: true,
				hasResidentKey: true,
			},
		},
	);
	return { cdp, authenticatorId };
}

export async function proveInSheet(page: Page) {
	const sheet = page.getByRole("dialog", { name: "Confirm it's you" });
	await expect(sheet).toBeVisible();
	await sheet.getByRole("button", { name: /^Prove with/ }).click();
	await expect(sheet).toHaveCount(0);
}

export function localhostBase() {
	return test.info().project.use.baseURL!.replace("127.0.0.1", "localhost");
}

export async function resetPasskeys(request: APIRequestContext) {
	await request.post("/api/v1/__mock/reset-passkeys", {
		headers: { "X-Pulsar": "1" },
	});
}

export const scrollConversationUp = (scroller: Locator, by: number | "top") =>
	scroller.evaluate((s, by) => {
		s.dispatchEvent(new WheelEvent("wheel", { deltaY: -100, bubbles: true }));
		s.scrollTop = by === "top" ? 0 : Math.max(0, s.scrollTop - by);
	}, by);
