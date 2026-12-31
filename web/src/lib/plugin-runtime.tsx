import type {
	PulsarWebApi,
	WebPluginModule,
} from "../../../src/web-plugin-sdk.ts";
import { PluginMount, reportPluginError } from "../components/PluginMount.tsx";
import { registerChatRenderer, registerChatTextTransform } from "./chat-ext.ts";
import {
	clearComponentOverrides,
	openPluginView,
	type PluginThemeEntry,
	type PluginViewEntry,
	pluginsReady,
	pluginThemes,
	pluginViews,
	registerCommand,
	registerComponentOverride,
	registerSettingsSection,
	registerSlot,
	type SlotName,
	safePluginFullscreenUrl,
	selectedPluginTheme,
	themeVersion,
} from "./registry.tsx";
import { navigate, parseHash } from "./router.ts";
import { appearance, setAppearance } from "./theme.ts";

export { openPluginView, safePluginFullscreenUrl };

interface ExtensionsManifest {
	themes: Array<{
		id: string;
		pluginId: string;
		label: string;
		colorScheme?: "light" | "dark";
		themeColor?: string;
		mode: "selectable" | "override";
		cssUrl: string;
	}>;
	views: Array<{
		id: string;
		pluginId: string;
		title: string;
		icon?: string;
		order?: number;
		iframeUrl?: string;
		fullscreen?: boolean;
		moduleUrl?: string;
	}>;
	scripts: Array<{
		pluginId: string;
		entryUrl: string;
		styleUrls: string[];
	}>;
}

const THEME_STORAGE_KEY = "pulsar.pluginTheme";
let started = false;
let barColored = false;
const activeCleanups: Array<() => void> = [];
const themeLinks = new Map<string, HTMLLinkElement>();

function readSavedTheme(): string | null {
	try {
		return localStorage.getItem(THEME_STORAGE_KEY);
	} catch {
		return null;
	}
}

function saveTheme(key: string | null) {
	try {
		if (key) localStorage.setItem(THEME_STORAGE_KEY, key);
		else localStorage.removeItem(THEME_STORAGE_KEY);
	} catch {}
}

export function applyPluginTheme(key: string | null) {
	selectedPluginTheme.value = key;
	saveTheme(key);
	const root = document.documentElement;
	if (!key) {
		root.removeAttribute("data-plugin-theme");
	} else {
		root.setAttribute("data-plugin-theme", key);
	}
	const list = pluginThemes.value;
	for (const [k, link] of themeLinks) {
		const info = list.find((t) => t.key === k);
		const shouldEnable =
			info?.mode === "override" || (key !== null && k === key);
		link.disabled = !shouldEnable;
	}
	const active = key ? list.find((t) => t.key === key) : undefined;
	if (active?.themeColor) {
		for (const m of document.querySelectorAll('meta[name="theme-color"]')) {
			m.setAttribute("content", active.themeColor);
		}
		barColored = true;
	} else if (barColored) {
		barColored = false;
		setAppearance(appearance.peek()); // writes the default bar color
	}
	themeVersion.value++;
}

function attachStylesheet(key: string, href: string, enabled: boolean) {
	let link = themeLinks.get(key);
	if (!link) {
		link = document.createElement("link");
		link.rel = "stylesheet";
		link.href = href;
		link.setAttribute("data-pulsar-plugin", key);
		document.head.appendChild(link);
		themeLinks.set(key, link);
	}
	link.disabled = !enabled;
}

type MinimalClient = PulsarWebApi["client"];

const RETRY_MIN_MS = 1000;
const RETRY_MAX_MS = 30_000;

async function readEvents(
	body: ReadableStream<Uint8Array>,
	signal: AbortSignal,
	onEvent: (event: string, data: unknown) => void,
) {
	const reader = body.getReader();
	const dec = new TextDecoder();
	let buf = "";
	let name = "message";
	let lines: string[] = [];
	for (;;) {
		const { done, value } = await reader.read();
		if (done) return;
		buf += dec.decode(value, { stream: true });
		for (let nl = buf.indexOf("\n"); nl >= 0; nl = buf.indexOf("\n")) {
			const line = buf.slice(0, nl).replace(/\r$/, "");
			buf = buf.slice(nl + 1);
			if (line.startsWith("event:")) name = line.slice(6).trim();
			else if (line.startsWith("data:")) lines.push(line.slice(5).trimStart());
			if (line) continue;
			const event = name;
			const raw = lines.join("\n");
			const empty = !lines.length;
			name = "message";
			lines = [];
			if (empty) continue;
			if (signal.aborted) return;
			let data: unknown = raw;
			try {
				data = JSON.parse(raw);
			} catch {}
			try {
				onEvent(event, data);
			} catch (err) {
				console.error("web plugin event handler failed:", err);
			}
		}
	}
}

function createInlineClient(fetchFn: typeof fetch): MinimalClient {
	const request = (path: string, init: RequestInit = {}) => {
		const headers = new Headers(init.headers);
		headers.set("X-Pulsar", "1");
		if (init.body !== undefined && !headers.has("Content-Type"))
			headers.set("Content-Type", "application/json");
		return fetchFn(path, { ...init, headers });
	};
	const json = async <T = unknown>(path: string, init: RequestInit = {}) => {
		const res = await request(path, init);
		if (!res.ok) throw new Error(`HTTP ${res.status}`);
		return (await res.json().catch(() => null)) as T;
	};
	const subscribePlugin = (
		pluginId: string,
		onEvent: (event: string, data: unknown) => void,
	) => {
		// EventSource cannot report an event whose name it does not know.
		const url = `/api/plugins/${encodeURIComponent(pluginId)}/events`;
		const ac = new AbortController();
		void (async () => {
			let delay = RETRY_MIN_MS;
			while (!ac.signal.aborted) {
				const openedAt = Date.now();
				try {
					const res = await request(url, {
						headers: { Accept: "text/event-stream" },
						signal: ac.signal,
					});
					if (res.ok && res.body)
						await readEvents(res.body, ac.signal, onEvent);
					else if (
						res.status >= 400 &&
						res.status < 500 &&
						![401, 408, 429].includes(res.status)
					)
						return;
				} catch {}
				if (Date.now() - openedAt > RETRY_MAX_MS) delay = RETRY_MIN_MS;
				await new Promise((r) => setTimeout(r, delay));
				delay = Math.min(delay * 2, RETRY_MAX_MS);
			}
		})();
		return () => ac.abort();
	};
	return {
		request,
		json,
		subscribePlugin,
	} as unknown as MinimalClient;
}

function createWebApi(pluginId: string, client: MinimalClient): PulsarWebApi {
	return {
		pluginId,
		client,
		slots: {
			register(slotName, entry) {
				const dispose = registerSlot(slotName as SlotName, {
					id: `${pluginId}:${entry.id}`,
					...(entry.order !== undefined ? { order: entry.order } : {}),
					...(entry.only ? { only: entry.only } : {}),
					component: (props) => (
						<PluginMount
							label={`${pluginId}:${entry.id}`}
							mount={entry.mount}
							props={props as unknown as Record<string, unknown>}
						/>
					),
				});
				return dispose;
			},
		},
		components: {
			replace(token, entry) {
				const dispose = registerComponentOverride(token, {
					id: `${pluginId}:${entry.id}`,
					pluginId,
					...(entry.order !== undefined ? { order: entry.order } : {}),
					mount: entry.mount,
				});
				activeCleanups.push(dispose);
				return dispose;
			},
		},
		views: {
			register(view) {
				return pluginViews.add({
					id: `${pluginId}:${view.id}`,
					pluginId,
					viewId: view.id,
					title: view.title,
					icon: view.icon,
					order: view.order,
					iframeUrl: view.iframeUrl,
					...(view.fullscreen ? { fullscreen: true } : {}),
					mount: view.mount,
				});
			},
		},
		palette: {
			register(cmd) {
				return registerCommand({
					id: `${pluginId}:${cmd.id}`,
					label: cmd.label,
					...(cmd.group ? { group: cmd.group } : {}),
					...(cmd.keys ? { keys: cmd.keys } : {}),
					...(cmd.keywords ? { keywords: cmd.keywords } : {}),
					...(cmd.when ? { when: cmd.when } : {}),
					run: cmd.run,
				});
			},
		},
		settings: {
			register(section) {
				return registerSettingsSection({
					id: `x-${pluginId}-${section.id}`,
					title: section.title,
					...(section.order !== undefined ? { order: section.order } : {}),
					...(section.when ? { when: section.when } : {}),
					desktop: ({ close }) => (
						<PluginMount
							label={`${pluginId}:settings:${section.id}`}
							mount={section.mount}
							props={{ close }}
						/>
					),
					phone: () => (
						<PluginMount
							label={`${pluginId}:settings:${section.id}`}
							mount={section.mount}
							props={{}}
						/>
					),
				});
			},
		},
		chat: {
			registerRenderer(r) {
				return registerChatRenderer({
					id: `${pluginId}:${r.id}`,
					...(r.order !== undefined ? { order: r.order } : {}),
					match: r.match,
					mount: r.mount as never,
				});
			},
			registerTextTransform(fn) {
				return registerChatTextTransform(fn);
			},
		},
		themes: {
			current: () => selectedPluginTheme.value,
			list: () => pluginThemes.value,
			select: (key) => applyPluginTheme(key),
		},
		api: {
			fetch: (path, init) => client.request(path, init),
			json: (path, init) => client.json(path, init),
		},
		events: {
			subscribePlugin: (pid, onEvent) => client.subscribePlugin(pid, onEvent),
		},
		navigate(path) {
			navigate(parseHash(path.startsWith("#") ? path : `#${path}`));
		},
	};
}

export async function loadWebPluginExtensions(
	opts: {
		fetcher?: typeof fetch;
		importer?: (url: string) => Promise<unknown>;
	} = {},
): Promise<void> {
	if (started) return;
	started = true;
	pluginsReady.value = "pending";
	const client = createInlineClient(
		opts.fetcher ?? globalThis.fetch.bind(globalThis),
	);
	try {
		const res = await client.request("/api/plugins/web/extensions");
		if (!res.ok) return;
		const manifest = (await res.json()) as ExtensionsManifest;

		// 1. Themes
		const themeEntries: PluginThemeEntry[] = (manifest.themes ?? []).map(
			(t) => ({
				key: `${t.pluginId}:${t.id}`,
				id: t.id,
				pluginId: t.pluginId,
				label: t.label,
				...(t.colorScheme ? { colorScheme: t.colorScheme } : {}),
				...(t.themeColor ? { themeColor: t.themeColor } : {}),
				mode: t.mode,
				cssUrl: t.cssUrl,
			}),
		);
		pluginThemes.value = themeEntries;
		const saved = readSavedTheme();
		const activeKey =
			saved && themeEntries.some((t) => t.key === saved) ? saved : null;
		for (const t of themeEntries) {
			attachStylesheet(
				t.key,
				t.cssUrl,
				t.mode === "override" || t.key === activeKey,
			);
		}
		if (activeKey) applyPluginTheme(activeKey);

		// 2. Declarative views (iframeUrl)
		for (const v of manifest.views ?? []) {
			if (!v.iframeUrl) continue;
			const entry: PluginViewEntry = {
				id: `${v.pluginId}:${v.id}`,
				pluginId: v.pluginId,
				viewId: v.id,
				title: v.title,
				icon: v.icon,
				order: v.order,
				iframeUrl: v.iframeUrl,
				...(v.fullscreen ? { fullscreen: true } : {}),
			};
			const disposeView = pluginViews.add(entry);
			const disposeCmd = registerCommand({
				id: `${v.pluginId}:view:${v.id}`,
				label: v.title,
				group: "Views",
				run: () => openPluginView(entry),
			});
			activeCleanups.push(disposeView, disposeCmd);
		}

		// 3. Script modules
		const importFn =
			opts.importer ?? ((url: string) => import(/* @vite-ignore */ url));
		for (const script of manifest.scripts ?? []) {
			for (const styleUrl of script.styleUrls ?? []) {
				const link = document.createElement("link");
				link.rel = "stylesheet";
				link.href = styleUrl;
				link.setAttribute("data-pulsar-plugin", script.pluginId);
				document.head.appendChild(link);
				activeCleanups.push(() => link.remove());
			}
			try {
				const mod = (await importFn(
					script.entryUrl,
				)) as Partial<WebPluginModule>;
				if (typeof mod?.setup === "function") {
					const cleanup = await mod.setup(
						createWebApi(script.pluginId, client),
					);
					if (typeof cleanup === "function") activeCleanups.push(cleanup);
				}
			} catch (err) {
				console.warn(`web plugin "${script.pluginId}" failed to load:`, err);
				reportPluginError(
					{
						pluginId: script.pluginId,
						message: err instanceof Error ? err.message : String(err),
						stack: err instanceof Error ? err.stack : undefined,
						source: "import",
					},
					opts.fetcher,
				);
			}
		}
	} catch {
		// Extensions endpoint absent or offline: stay silent.
	} finally {
		pluginsReady.value = "ready";
	}
}

/** Test-only reset helper. */
export function resetWebPluginRuntime() {
	for (const fn of activeCleanups.splice(0).reverse()) {
		try {
			fn();
		} catch {}
	}
	clearComponentOverrides();
	for (const link of themeLinks.values()) link.remove();
	themeLinks.clear();
	pluginThemes.value = [];
	selectedPluginTheme.value = null;
	started = false;
	pluginsReady.value = "ready";
}
