import { afterEach, describe, expect, test } from "bun:test";
import {
	applyChatTextTransforms,
	matchChatRenderer,
} from "../src/lib/chat-ext.ts";
import { parseHash } from "../src/lib/hash.ts";
import {
	applyPluginTheme,
	loadWebPluginExtensions,
	resetWebPluginRuntime,
} from "../src/lib/plugin-runtime.tsx";
import {
	findPluginView,
	pluginsReady,
	pluginThemes,
	pluginViews,
	registerPage,
	selectedPluginTheme,
} from "../src/lib/registry.tsx";
import { routeTitle } from "../src/lib/route-title.ts";

afterEach(() => {
	resetWebPluginRuntime();
});

describe("web plugin runtime and routing", () => {
	test("parses #/p/<pluginId>/<viewId> routes and resolves title", () => {
		const r = parseHash("#/p/office-3d/floor");
		expect(r).toEqual({
			view: "plugin",
			pluginId: "office-3d",
			viewId: "floor",
		});
		expect(routeTitle(r)).toBe("Floor");

		const dispose = pluginViews.add({
			id: "office-3d:floor",
			pluginId: "office-3d",
			viewId: "floor",
			title: "Main Office Floor",
			iframeUrl: "/p/office-3d/",
		});
		expect(findPluginView("office-3d", "floor")?.title).toBe(
			"Main Office Floor",
		);
		expect(routeTitle(r)).toBe("Main Office Floor");
		dispose();
	});

	test("registerPage sets map entry before invoking page listeners and cleans up", () => {
		const dispose = registerPage({
			name: "plugin-test-page",
			desktop: () => null,
		});
		expect(parseHash("#/plugin-test-page")).toEqual({
			view: "page",
			name: "plugin-test-page",
		});
		dispose();
		expect(parseHash("#/plugin-test-page").view).toBe("notfound");
	});

	test("loads manifest themes, iframe views, and ESM script module with chat hooks", async () => {
		const origDoc = globalThis.document;
		const origLocalStorage = globalThis.localStorage;
		const links: Array<{ href: string; disabled: boolean }> = [];
		const attrs = new Map<string, string>();
		const store = new Map<string, string>();

		// Minimal DOM shim for Bun unit test.
		globalThis.localStorage = {
			getItem: (k: string) => store.get(k) ?? null,
			setItem: (k: string, v: string) => void store.set(k, v),
			removeItem: (k: string) => void store.delete(k),
		} as unknown as Storage;
		globalThis.document = {
			documentElement: {
				setAttribute: (k: string, v: string) => void attrs.set(k, v),
				removeAttribute: (k: string) => void attrs.delete(k),
			},
			head: {
				appendChild: (el: { href: string; disabled: boolean }) => {
					links.push(el);
					return el;
				},
			},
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
							themes: [
								{
									id: "midnight",
									pluginId: "skin",
									label: "Midnight",
									colorScheme: "dark",
									mode: "selectable",
									cssUrl: "/api/plugins/web/themes/skin/midnight.css",
								},
							],
							views: [
								{
									id: "office",
									pluginId: "office-3d",
									title: "3D Office",
									iframeUrl: "/p/office-3d/",
								},
							],
							scripts: [
								{
									pluginId: "chat-ext",
									entryUrl: "/api/plugins/web/assets/chat-ext/ext.js",
									styleUrls: [],
								},
							],
						}),
					)) as unknown as typeof fetch,
				importer: async () => ({
					setup(web: {
						chat: {
							registerTextTransform: (fn: (s: string) => string) => () => void;
							registerRenderer: (r: {
								id: string;
								match: (ctx: { toolName?: string }) => boolean;
								mount: () => () => void;
							}) => () => void;
						};
						themes: { select: (k: string | null) => void };
					}) {
						web.themes.select("skin:midnight");
						const offT = web.chat.registerTextTransform((s) => `${s} [mod]`);
						const offR = web.chat.registerRenderer({
							id: "custom-tool",
							match: (ctx) => ctx.toolName === "special_tool",
							mount: () => () => {},
						});
						return () => {
							offT();
							offR();
						};
					},
				}),
			});

			expect(pluginsReady.value).toBe("ready");
			expect(pluginThemes.value.map((t) => t.key)).toEqual(["skin:midnight"]);
			expect(selectedPluginTheme.value).toBe("skin:midnight");
			expect(attrs.get("data-plugin-theme")).toBe("skin:midnight");
			expect(findPluginView("office-3d", "office")?.iframeUrl).toBe(
				"/p/office-3d/",
			);
			expect(applyChatTextTransforms("hello", {})).toBe("hello [mod]");
			expect(
				matchChatRenderer({ kind: "tool", toolName: "special_tool", event: {} })
					?.id,
			).toBe("chat-ext:custom-tool");
			expect(
				matchChatRenderer({ kind: "tool", toolName: "read", event: {} }),
			).toBeUndefined();
		} finally {
			globalThis.document = origDoc;
			globalThis.localStorage = origLocalStorage;
		}
	});

	test("the default theme gets its browser bar color back", () => {
		const origDoc = globalThis.document;
		const meta = { content: "#f4f5f8", dataset: {} };
		globalThis.document = {
			documentElement: { setAttribute() {}, removeAttribute() {} },
			querySelectorAll: () => [meta],
		} as unknown as Document;
		pluginThemes.value = [
			{ key: "skin:red", themeColor: "#ff0000" },
		] as typeof pluginThemes.value;
		try {
			applyPluginTheme("skin:red");
			expect(meta.content).toBe("#ff0000");
			applyPluginTheme(null);
			expect(meta.content).toBe("#f4f5f8");
			// An appearance change under the plugin theme sets its own color.
			applyPluginTheme("skin:red");
			meta.content = "#0e0f14";
			applyPluginTheme(null);
			expect(meta.content).toBe("#0e0f14");
		} finally {
			pluginThemes.value = [];
			globalThis.document = origDoc;
		}
	});
});
