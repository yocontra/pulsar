import { access, readFile, realpath, stat } from "node:fs/promises";
import { dirname, extname, join, normalize, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { installRoot, retainedBuilds } from "../../../paths.ts";
import {
	definePlugin,
	HTTP_ROUTE,
	HTTP_UI,
	type PluginId,
	WEB_EXTENSION,
	type WebExtensionContribution,
} from "../../../plugin-sdk.ts";

const ASSET_MIME: Record<string, string> = {
	".js": "text/javascript; charset=utf-8",
	".mjs": "text/javascript; charset=utf-8",
	".css": "text/css; charset=utf-8",
	".json": "application/json",
	".svg": "image/svg+xml",
	".png": "image/png",
	".jpg": "image/jpeg",
	".jpeg": "image/jpeg",
	".webp": "image/webp",
	".woff2": "font/woff2",
	".wasm": "application/wasm",
};

async function findWebRoot(): Promise<string | null> {
	for (const rel of [
		"./web/",
		"../../dist/web/",
		"../../../dist/web/",
		"../../../../dist/web/",
	]) {
		const dir = fileURLToPath(new URL(rel, import.meta.url));
		try {
			await access(join(dir, "index.html"));
			return dir;
		} catch {}
	}
	return null;
}

function safeUnder(base: string, rel: string): string | null {
	const cleaned = rel.replace(/^\/+/, "");
	if (!cleaned || cleaned.includes("\0")) return null;
	const full = resolve(base, normalize(cleaned));
	if (full === base || !full.startsWith(base + sep)) return null;
	return full;
}

interface ExtensionRecord {
	pluginId: PluginId;
	ext: WebExtensionContribution;
}

export const webPlugin = definePlugin({
	id: "web",
	name: "Pulsar Web UI",
	description: "Built-in desktop and mobile web app, plus UI extension host.",

	async daemon(ctx) {
		const webRoot = await findWebRoot();
		let builtApp: { mtime: number; build: string | undefined } | null = null;
		let olderApps: { at: number; roots: Promise<string[]> } | null = null;

		const readWebBuild = async (): Promise<string | undefined> => {
			if (!webRoot) return undefined;
			const file = join(webRoot, "index.html");
			try {
				const mtime = (await stat(file)).mtimeMs;
				if (builtApp?.mtime !== mtime) {
					const html = await readFile(file, "utf8");
					const build = /<meta name="pulsar-build" content="([0-9a-f]+)">/.exec(
						html,
					)?.[1];
					builtApp = { mtime, build };
				}
				return builtApp.build;
			} catch {
				return undefined;
			}
		};

		const readOlderDirs = async (): Promise<string[]> => {
			if (!webRoot) return [];
			const now = Date.now();
			if (olderApps && now - olderApps.at < 30_000) return olderApps.roots;
			const roots = (async () => {
				try {
					const own = await realpath(webRoot);
					const install = await realpath(installRoot());
					const version = dirname(dirname(own));
					if (dirname(version) !== install) return [];
					const self = version.slice(install.length + 1);
					return (await retainedBuilds(install))
						.filter((v) => v !== self)
						.map((v) => join(install, v, "dist", "web"));
				} catch {
					return [];
				}
			})();
			olderApps = { at: now, roots };
			return roots;
		};

		if (webRoot) {
			ctx.contribute(HTTP_UI, {
				dir: webRoot,
				olderDirs: readOlderDirs,
				webBuild: readWebBuild,
				spa: true,
				title: "Pulsar",
				rootCandidate: true,
				allowTeam: true,
				immutablePrefixes: ["/_app/"],
			});
		}

		// Observe WEB_EXTENSION contributions from other plugins and expose them
		// through `/api/plugins/web/{extensions,themes/*,assets/*}`.
		let extensions: ExtensionRecord[] = [];
		ctx.observe(WEB_EXTENSION, (entries) => {
			extensions = entries.map((e) => ({ pluginId: e.pluginId, ext: e.value }));
		});

		const findByPlugin = (pluginId: string) =>
			extensions.filter((e) => e.pluginId === pluginId);

		ctx.contribute(HTTP_ROUTE, {
			allowTeam: false,
			fetch: async (_req, rctx) => {
				const path = rctx.path;

				if (path === "/extensions") {
					const themes = [];
					const views = [];
					const scripts = [];
					for (const { pluginId, ext } of extensions) {
						for (const t of ext.themes ?? []) {
							themes.push({
								id: t.id,
								pluginId,
								label: t.label,
								...(t.colorScheme ? { colorScheme: t.colorScheme } : {}),
								...(t.themeColor ? { themeColor: t.themeColor } : {}),
								mode: t.mode ?? "selectable",
								cssUrl: `/api/plugins/web/themes/${encodeURIComponent(pluginId)}/${encodeURIComponent(t.id)}.css`,
							});
						}
						for (const v of ext.views ?? []) {
							views.push({
								id: v.id,
								pluginId,
								title: v.title,
								...(v.icon ? { icon: v.icon } : {}),
								...(v.order !== undefined ? { order: v.order } : {}),
								...(v.iframeUrl ? { iframeUrl: v.iframeUrl } : {}),
								...(v.module
									? {
											moduleUrl: `/api/plugins/web/assets/${encodeURIComponent(pluginId)}/${v.module.replace(/^\/+/, "")}`,
										}
									: {}),
							});
						}
						for (const s of ext.scripts ?? []) {
							scripts.push({
								pluginId,
								entryUrl: `/api/plugins/web/assets/${encodeURIComponent(pluginId)}/${s.entry.replace(/^\/+/, "")}`,
								styleUrls: (s.styles ?? []).map(
									(st) =>
										`/api/plugins/web/assets/${encodeURIComponent(pluginId)}/${st.replace(/^\/+/, "")}`,
								),
							});
						}
					}
					return Response.json({ themes, views, scripts });
				}

				const themeMatch =
					/^\/themes\/([a-z][a-z0-9-]{0,63})\/([a-zA-Z0-9._-]+)\.css$/.exec(
						path,
					);
				if (themeMatch) {
					const [, pluginId, themeId] = themeMatch;
					for (const rec of findByPlugin(pluginId!)) {
						const theme = rec.ext.themes?.find((t) => t.id === themeId);
						if (!theme) continue;
						if (typeof theme.css === "string") {
							return new Response(theme.css, {
								status: 200,
								headers: {
									"Content-Type": "text/css; charset=utf-8",
									"Cache-Control": "no-cache",
								},
							});
						}
						if (theme.cssFile && rec.ext.assetsDir) {
							const file = safeUnder(resolve(rec.ext.assetsDir), theme.cssFile);
							if (file) {
								try {
									const body = await readFile(file, "utf8");
									return new Response(body, {
										status: 200,
										headers: {
											"Content-Type": "text/css; charset=utf-8",
											"Cache-Control": "no-cache",
										},
									});
								} catch {}
							}
						}
					}
					return new Response("theme not found", { status: 404 });
				}

				const assetMatch = /^\/assets\/([a-z][a-z0-9-]{0,63})\/(.+)$/.exec(
					path,
				);
				if (assetMatch) {
					const [, pluginId, rawRel] = assetMatch;
					let rel: string;
					try {
						rel = decodeURIComponent(rawRel!);
					} catch {
						return new Response("bad path", { status: 400 });
					}
					for (const rec of findByPlugin(pluginId!)) {
						if (!rec.ext.assetsDir) continue;
						const file = safeUnder(resolve(rec.ext.assetsDir), rel);
						if (!file) continue;
						try {
							const data = await readFile(file);
							const mime =
								ASSET_MIME[extname(file).toLowerCase()] ??
								"application/octet-stream";
							return new Response(data, {
								status: 200,
								headers: {
									"Content-Type": mime,
									"Cache-Control": "no-cache",
								},
							});
						} catch {}
					}
					return new Response("asset not found", { status: 404 });
				}

				return Response.json(
					{ error: { code: "not_found", message: `no route ${path}` } },
					{ status: 404 },
				);
			},
		});
	},
});
