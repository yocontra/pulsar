import { access, readFile, realpath, stat } from "node:fs/promises";
import { dirname, extname, join, normalize, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { installRoot, retainedBuilds } from "../../../paths.ts";
import {
	definePlugin,
	HTTP_ROUTE,
	HTTP_UI,
	type PluginId,
	type PluginPrincipal,
	WEB_EXTENSION,
	type WebExtensionContribution,
} from "../../../plugin-sdk.ts";
import type { PulsarService } from "../../../service/index.ts";
import { INTERNAL_SERVICE } from "../../internal.ts";

const MAX_TOTAL_ERRORS = 200;
const MAX_PER_PLUGIN_ERRORS = 50;
const MAX_PLUGIN_ID_LEN = 80;
const MAX_ERROR_MSG_LEN = 1000;
const MAX_ERROR_STACK_LEN = 4000;
const MAX_ERROR_SOURCE_LEN = 200;

export interface BrowserPluginError {
	id: number;
	pluginId: string;
	message: string;
	stack?: string;
	source?: string;
	at: number;
}

function clampText(value: unknown, max: number): string | undefined {
	if (typeof value !== "string") return undefined;
	const trimmed = value.trim();
	if (!trimmed) return undefined;
	return trimmed.length > max ? trimmed.slice(0, max) : trimmed;
}

function isVerifiedOwner(principal: PluginPrincipal): boolean {
	return (
		principal.kind === "terminal" ||
		(principal.kind === "human" && principal.verified === true)
	);
}

async function readJsonObject(
	req: Request,
): Promise<Record<string, unknown> | null> {
	try {
		const raw = await req.text();
		if (!raw.trim()) return {};
		const parsed = JSON.parse(raw);
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
			return null;
		}
		return parsed as Record<string, unknown>;
	} catch {
		return null;
	}
}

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

		// Observe INTERNAL_SERVICE for plugin error events and pluginApi management.
		let serviceRef: PulsarService | null = null;
		ctx.use(INTERNAL_SERVICE, (service) => {
			serviceRef = service;
			return () => {
				if (serviceRef === service) serviceRef = null;
			};
		});

		// Bounded ring buffer for browser plugin error attribution.
		let errorSeq = 0;
		const allErrors: BrowserPluginError[] = [];
		const recordError = (entry: Omit<BrowserPluginError, "id" | "at">) => {
			const record: BrowserPluginError = {
				id: ++errorSeq,
				pluginId: entry.pluginId,
				message: entry.message,
				...(entry.stack ? { stack: entry.stack } : {}),
				...(entry.source ? { source: entry.source } : {}),
				at: Date.now(),
			};
			allErrors.push(record);
			// Enforce per-plugin cap (oldest evicted first).
			let pluginCount = 0;
			for (let i = allErrors.length - 1; i >= 0; i--) {
				if (allErrors[i]!.pluginId === record.pluginId) {
					pluginCount++;
					if (pluginCount > MAX_PER_PLUGIN_ERRORS) {
						allErrors.splice(i, 1);
					}
				}
			}
			// Enforce total cap.
			while (allErrors.length > MAX_TOTAL_ERRORS) {
				allErrors.shift();
			}
			serviceRef?.events.emit("pluginErrors", {
				pluginId: record.pluginId,
				message: record.message,
				...(record.stack ? { stack: record.stack } : {}),
				at: record.at,
			});
			return record;
		};

		const listErrors = () => {
			const items = [...allErrors].reverse();
			const byPlugin: Record<string, BrowserPluginError[]> = {};
			for (const item of items) {
				let bucket = byPlugin[item.pluginId];
				if (!bucket) {
					bucket = [];
					byPlugin[item.pluginId] = bucket;
				}
				bucket.push(item);
			}
			return { items, byPlugin };
		};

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
			fetch: async (req, rctx) => {
				const path = rctx.path;
				const method = req.method.toUpperCase();

				// Browser plugin error reporting & retrieval.
				if (path === "/errors") {
					if (method === "POST") {
						const body = await readJsonObject(req);
						if (!body) {
							return Response.json(
								{
									error: {
										code: "bad_request",
										message: "invalid JSON body",
									},
								},
								{ status: 400 },
							);
						}
						const pluginId = clampText(body.pluginId, MAX_PLUGIN_ID_LEN);
						const message = clampText(body.message, MAX_ERROR_MSG_LEN);
						if (!pluginId || !message) {
							return Response.json(
								{
									error: {
										code: "bad_request",
										message: "pluginId and message are required",
									},
								},
								{ status: 400 },
							);
						}
						const stack = clampText(body.stack, MAX_ERROR_STACK_LEN);
						const source = clampText(body.source, MAX_ERROR_SOURCE_LEN);
						const error = recordError({ pluginId, message, stack, source });
						return Response.json({ ok: true, error });
					}
					if (method === "GET") {
						if (rctx.principal.kind === "peer") {
							return Response.json(
								{
									error: {
										code: "forbidden",
										message: "owner access required",
									},
								},
								{ status: 403 },
							);
						}
						return Response.json(listErrors());
					}
					return Response.json(
						{
							error: {
								code: "method_not_allowed",
								message: `method ${method} not allowed`,
							},
						},
						{ status: 405 },
					);
				}

				// Owner-verified plugin management routes backed by service.pluginApi.
				if (path.startsWith("/manage/")) {
					if (path === "/manage/list") {
						if (method !== "GET") {
							return Response.json(
								{
									error: {
										code: "method_not_allowed",
										message: `method ${method} not allowed`,
									},
								},
								{ status: 405 },
							);
						}
						if (rctx.principal.kind === "peer") {
							return Response.json(
								{
									error: {
										code: "forbidden",
										message: "owner access required",
									},
								},
								{ status: 403 },
							);
						}
						const plugins = serviceRef?.pluginApi
							? serviceRef.pluginApi.list()
							: [];
						const summary = serviceRef?.pluginApi?.summary
							? serviceRef.pluginApi.summary()
							: undefined;
						return Response.json({ plugins, ...(summary ? { summary } : {}) });
					}

					if (
						path === "/manage/enable" ||
						path === "/manage/disable" ||
						path === "/manage/reload" ||
						path === "/manage/ui"
					) {
						if (method !== "POST") {
							return Response.json(
								{
									error: {
										code: "method_not_allowed",
										message: `method ${method} not allowed`,
									},
								},
								{ status: 405 },
							);
						}
						if (!isVerifiedOwner(rctx.principal)) {
							return Response.json(
								{
									error: {
										code: "forbidden",
										message: "verified owner session required",
									},
								},
								{ status: 403 },
							);
						}
						const pluginApi = serviceRef?.pluginApi;
						if (!pluginApi) {
							return Response.json(
								{
									error: {
										code: "unavailable",
										message: "plugin host is not active",
									},
								},
								{ status: 503 },
							);
						}
						const body = await readJsonObject(req);
						if (!body) {
							return Response.json(
								{
									error: {
										code: "bad_request",
										message: "invalid JSON body",
									},
								},
								{ status: 400 },
							);
						}
						try {
							if (path === "/manage/enable" || path === "/manage/disable") {
								const id = clampText(body.id, MAX_PLUGIN_ID_LEN);
								if (!id) {
									return Response.json(
										{
											error: {
												code: "bad_request",
												message: "id is required",
											},
										},
										{ status: 400 },
									);
								}
								const plugins =
									path === "/manage/enable"
										? await pluginApi.enable(id)
										: await pluginApi.disable(id);
								return Response.json({ plugins });
							}
							if (path === "/manage/reload") {
								const id = clampText(body.id, MAX_PLUGIN_ID_LEN);
								const plugins = await pluginApi.reload(id);
								return Response.json({ plugins });
							}
							// /manage/ui
							if (body.root !== null && typeof body.root !== "string") {
								return Response.json(
									{
										error: {
											code: "bad_request",
											message: "root must be a plugin id string or null",
										},
									},
									{ status: 400 },
								);
							}
							const root =
								body.root === null
									? null
									: (clampText(body.root, MAX_PLUGIN_ID_LEN) ?? null);
							return Response.json(await pluginApi.setRootUi(root));
						} catch (err) {
							return Response.json(
								{
									error: {
										code: "plugin_error",
										message: err instanceof Error ? err.message : String(err),
									},
								},
								{ status: 400 },
							);
						}
					}
				}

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
								...(v.fullscreen ? { fullscreen: true } : {}),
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
