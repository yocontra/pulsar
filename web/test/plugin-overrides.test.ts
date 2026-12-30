import { afterEach, describe, expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type {
	HttpRouteContribution,
	PluginId,
	PluginPrincipal,
} from "../../src/plugin-sdk.ts";
import { webPlugin } from "../../src/plugins/builtin/web/daemon.ts";
import { INTERNAL_SERVICE } from "../../src/plugins/internal.ts";
import {
	PluginErrorBoundary,
	reportPluginError,
	resetReportedPluginErrors,
} from "../src/components/PluginMount.tsx";
import {
	loadWebPluginExtensions,
	resetWebPluginRuntime,
} from "../src/lib/plugin-runtime.tsx";
import {
	COMPONENT_TOKENS,
	clearComponentOverrides,
	getComponentOverride,
	OverridableComponent,
	registerComponentOverride,
} from "../src/lib/registry.tsx";

afterEach(() => {
	resetWebPluginRuntime();
	clearComponentOverrides();
	resetReportedPluginErrors();
});

describe("component override tokens and error attribution", () => {
	test("supports all 5 component override tokens with ordering and cleanup", () => {
		expect(COMPONENT_TOKENS).toEqual([
			"SessionHeader",
			"ComposerFooter",
			"MessageFooter",
			"SidebarRow",
			"RunSummaryLine",
		]);

		const off1 = registerComponentOverride("SessionHeader", {
			id: "plug-a:header-low",
			pluginId: "plug-a",
			order: 1,
			mount: () => undefined,
		});
		const off2 = registerComponentOverride("SessionHeader", {
			id: "plug-b:header-high",
			pluginId: "plug-b",
			order: 10,
			mount: () => undefined,
		});

		expect(getComponentOverride("SessionHeader")?.id).toBe(
			"plug-b:header-high",
		);
		off2();
		expect(getComponentOverride("SessionHeader")?.id).toBe("plug-a:header-low");
		off1();
		expect(getComponentOverride("SessionHeader")).toBeUndefined();
	});

	test("OverridableComponent renders built-in fallback when no override is registered", () => {
		const html = renderToStaticMarkup(
			createElement(
				OverridableComponent,
				{ token: "RunSummaryLine" },
				createElement("span", null, "Built-in summary"),
			),
		);
		expect(html).toContain("Built-in summary");
	});

	test("web.components.replace registers an override and cleans up on runtime reset", async () => {
		const origDoc = globalThis.document;
		const origLocalStorage = globalThis.localStorage;
		globalThis.localStorage = {
			getItem: () => null,
			setItem: () => {},
			removeItem: () => {},
		} as unknown as Storage;
		globalThis.document = {
			documentElement: { setAttribute() {}, removeAttribute() {} },
			head: { appendChild: (el: unknown) => el },
			createElement: () => ({
				rel: "",
				href: "",
				disabled: false,
				setAttribute() {},
				remove() {},
			}),
			querySelectorAll: () => [],
		} as unknown as Document;

		try {
			await loadWebPluginExtensions({
				fetcher: (async () =>
					new Response(
						JSON.stringify({
							themes: [],
							views: [],
							scripts: [
								{
									pluginId: "custom-ui",
									entryUrl: "/api/plugins/web/assets/custom-ui/index.js",
									styleUrls: [],
								},
							],
						}),
					)) as unknown as typeof fetch,
				importer: async () => ({
					setup(web: {
						components: {
							replace: (
								token: string,
								entry: { id: string; mount: () => undefined },
							) => () => void;
						};
					}) {
						return web.components.replace("MessageFooter", {
							id: "footer",
							mount: () => undefined,
						});
					},
				}),
			});

			expect(getComponentOverride("MessageFooter")?.id).toBe(
				"custom-ui:footer",
			);
			resetWebPluginRuntime();
			expect(getComponentOverride("MessageFooter")).toBeUndefined();
		} finally {
			globalThis.document = origDoc;
			globalThis.localStorage = origLocalStorage;
		}
	});

	test("reports ESM import failures to /api/plugins/web/errors", async () => {
		const reported: Array<{ url: string; body: Record<string, unknown> }> = [];
		const origDoc = globalThis.document;
		const origLocalStorage = globalThis.localStorage;
		globalThis.localStorage = {
			getItem: () => null,
			setItem: () => {},
			removeItem: () => {},
		} as unknown as Storage;
		globalThis.document = {
			documentElement: { setAttribute() {}, removeAttribute() {} },
			head: { appendChild: (el: unknown) => el },
			createElement: () => ({
				rel: "",
				href: "",
				disabled: false,
				setAttribute() {},
				remove() {},
			}),
			querySelectorAll: () => [],
		} as unknown as Document;

		try {
			await loadWebPluginExtensions({
				fetcher: (async (url: string, init?: RequestInit) => {
					if (url.endsWith("/errors")) {
						reported.push({
							url,
							body: JSON.parse(String(init?.body ?? "{}")),
						});
						return new Response(JSON.stringify({ ok: true }));
					}
					return new Response(
						JSON.stringify({
							themes: [],
							views: [],
							scripts: [
								{
									pluginId: "broken-plugin",
									entryUrl: "/api/plugins/web/assets/broken-plugin/bad.js",
									styleUrls: [],
								},
							],
						}),
					);
				}) as unknown as typeof fetch,
				importer: async () => {
					throw new Error("SyntaxError: unexpected token");
				},
			});

			expect(reported.length).toBe(1);
			expect(reported[0]?.body.pluginId).toBe("broken-plugin");
			expect(reported[0]?.body.source).toBe("import");
			expect(String(reported[0]?.body.message)).toContain("SyntaxError");
		} finally {
			globalThis.document = origDoc;
			globalThis.localStorage = origLocalStorage;
		}
	});

	test("reportPluginError deduplicates identical errors and PluginErrorBoundary catches crashes", () => {
		const calls: unknown[] = [];
		const fakeFetch = (async (_url: string, init?: RequestInit) => {
			calls.push(JSON.parse(String(init?.body ?? "{}")));
			return new Response(JSON.stringify({ ok: true }));
		}) as unknown as typeof fetch;

		reportPluginError(
			{ pluginId: "alpha:widget", message: "boom", source: "render" },
			fakeFetch,
		);
		reportPluginError(
			{ pluginId: "alpha:widget", message: "boom", source: "render" },
			fakeFetch,
		);
		expect(calls.length).toBe(1);
		expect((calls[0] as { pluginId: string }).pluginId).toBe("alpha");

		const derived = PluginErrorBoundary.getDerivedStateFromError(
			new Error("render crash"),
		);
		expect(derived).toEqual({ error: "render crash" });
	});

	test("web daemon /errors ring buffer and owner-verified /manage/* routes", async () => {
		let route: HttpRouteContribution | null = null;
		let useService: ((svc: unknown) => () => void) | null = null;
		const emitted: Array<{ event: string; data: unknown }> = [];
		const fakeService = {
			events: {
				emit: (event: string, data: unknown) => {
					emitted.push({ event, data });
				},
			},
			pluginApi: {
				list: () => [{ id: "web", name: "Web", enabled: true }],
				enable: async (id: string) => [{ id, enabled: true }],
				disable: async (id: string) => [{ id, enabled: false }],
				reload: async (id?: string) => [{ id: id ?? "all", reloaded: true }],
				setRootUi: async (root: string | null) => ({ rootUi: root }),
				summary: () => ({ rootUi: null }),
			},
		};

		await webPlugin.daemon?.({
			pluginId: "web",
			config: {},
			contribute(point: { id: string }, value: unknown) {
				if (point.id === "pulsar.http.route") {
					route = value as HttpRouteContribution;
				}
				return () => {};
			},
			observe() {
				return () => {};
			},
			use(token: { id: string }, cb: (svc: unknown) => () => void) {
				if (token.id === INTERNAL_SERVICE.id) {
					useService = cb;
					cb(fakeService);
				}
				return () => {};
			},
		} as never);

		expect(route).not.toBeNull();
		expect(useService).not.toBeNull();

		const call = (
			method: string,
			path: string,
			principal: PluginPrincipal,
			body?: unknown,
		) =>
			route!.fetch(
				new Request(`http://localhost${path}`, {
					method,
					headers: body ? { "Content-Type": "application/json" } : undefined,
					body: body !== undefined ? JSON.stringify(body) : undefined,
				}),
				{
					pluginId: "web" as PluginId,
					principal,
					session: null,
					path,
					params: {},
				},
			);

		const unverifiedHuman: PluginPrincipal = {
			kind: "human",
			login: "alice",
			node: "mac",
			verified: false,
		};
		const verifiedHuman: PluginPrincipal = {
			kind: "human",
			login: "alice",
			node: "mac",
			verified: true,
		};
		const terminal: PluginPrincipal = { kind: "terminal" };

		// POST /errors records & emits pluginErrors
		const postErr = await call("POST", "/errors", unverifiedHuman, {
			pluginId: "demo",
			message: "boom",
			source: "render",
		});
		expect(postErr.status).toBe(200);
		expect(emitted.length).toBe(1);
		expect(emitted[0]?.event).toBe("pluginErrors");

		// GET /errors returns items & byPlugin (peer denied)
		const peerGet = await call("GET", "/errors", {
			kind: "peer",
			machineId: "m1",
		});
		expect(peerGet.status).toBe(403);
		const ownerGet = await call("GET", "/errors", verifiedHuman);
		expect(ownerGet.status).toBe(200);
		const errJson = (await ownerGet.json()) as {
			items: Array<{ pluginId: string }>;
			byPlugin: Record<string, Array<{ message: string }>>;
		};
		expect(errJson.items.length).toBe(1);
		expect(errJson.byPlugin.demo?.[0]?.message).toBe("boom");

		// Mutating /manage/* routes MUST reject unverified principals with 403.
		for (const [path, body] of [
			["/manage/enable", { id: "demo" }],
			["/manage/disable", { id: "demo" }],
			["/manage/reload", { id: "demo" }],
			["/manage/ui", { root: "demo" }],
		] as const) {
			const denied = await call("POST", path, unverifiedHuman, body);
			expect(denied.status).toBe(403);
			const deniedAgent = await call(
				"POST",
				path,
				{ kind: "agent", agentId: "a1" },
				body,
			);
			expect(deniedAgent.status).toBe(403);
		}

		// Verified human & terminal succeed.
		expect((await call("GET", "/manage/list", verifiedHuman)).status).toBe(200);
		expect(
			(await call("POST", "/manage/enable", verifiedHuman, { id: "demo" }))
				.status,
		).toBe(200);
		expect(
			(await call("POST", "/manage/disable", terminal, { id: "demo" })).status,
		).toBe(200);
		expect((await call("POST", "/manage/reload", terminal, {})).status).toBe(
			200,
		);
		const uiRes = await call("POST", "/manage/ui", verifiedHuman, {
			root: null,
		});
		expect(uiRes.status).toBe(200);
		expect(await uiRes.json()).toEqual({ rootUi: null });
	});
});
