import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { Settings } from "../net/config.ts";
import { pluginsConfigPath } from "../paths.ts";
import { type PluginId, parsePluginId } from "../plugin-sdk.ts";

export const BUILTIN_PLUGIN_IDS = [
	"web",
	"mesh",
	"ssh",
	"ports",
	"artifacts",
] as const;
export type BuiltinPluginId = (typeof BUILTIN_PLUGIN_IDS)[number];

export interface PluginConfigEntry {
	enabled?: boolean;
	source?: "builtin" | "npm" | "local";
	package?: string;
	path?: string;
	version?: string;
	config?: Record<string, unknown>;
}

export interface PluginsFile {
	version: 1;
	plugins: Record<string, PluginConfigEntry>;
	ui?: { root?: string | null };
}

export function isBuiltinPluginId(id: string): id is BuiltinPluginId {
	return (BUILTIN_PLUGIN_IDS as readonly string[]).includes(id);
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
	return v !== null && typeof v === "object" && !Array.isArray(v);
}

/** The name under which agents see the MCP tool of a plugin. */
export function formatPluginMcpToolName(
	pluginId: string,
	rawToolName: string,
	rawName?: boolean,
): string {
	if (rawName && isBuiltinPluginId(pluginId)) return rawToolName;
	return `plugin_${pluginId.replace(/-/g, "_")}_${rawToolName.replace(/-/g, "_")}`;
}

export function parsePluginsFile(text: string): PluginsFile {
	try {
		const raw = JSON.parse(text) as unknown;
		if (!isPlainObject(raw)) return { version: 1, plugins: {} };
		const plugins: Record<string, PluginConfigEntry> = {};
		if (isPlainObject(raw.plugins)) {
			for (const [k, v] of Object.entries(raw.plugins)) {
				if (!parsePluginId(k) || !isPlainObject(v)) continue;
				const entry: PluginConfigEntry = {};
				if (typeof v.enabled === "boolean") entry.enabled = v.enabled;
				if (
					v.source === "builtin" ||
					v.source === "npm" ||
					v.source === "local"
				)
					entry.source = v.source;
				if (typeof v.package === "string") entry.package = v.package;
				if (typeof v.path === "string") entry.path = v.path;
				if (typeof v.version === "string") entry.version = v.version;
				if (isPlainObject(v.config)) entry.config = { ...v.config };
				plugins[k] = entry;
			}
		}
		const ui = isPlainObject(raw.ui)
			? {
					root:
						raw.ui.root === null
							? null
							: typeof raw.ui.root === "string"
								? raw.ui.root
								: undefined,
				}
			: undefined;
		return { version: 1, plugins, ...(ui ? { ui } : {}) };
	} catch {
		return { version: 1, plugins: {} };
	}
}

export async function readPluginsFileAsync(
	file = pluginsConfigPath(),
): Promise<PluginsFile> {
	try {
		return parsePluginsFile(await readFile(file, "utf8"));
	} catch {
		return { version: 1, plugins: {} };
	}
}

/** Read for a change: a damaged file throws, because a write would lose it. */
export async function readPluginsFileForEdit(
	file = pluginsConfigPath(),
): Promise<PluginsFile> {
	let text: string;
	try {
		text = await readFile(file, "utf8");
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code === "ENOENT")
			return { version: 1, plugins: {} };
		throw err;
	}
	if (text.trim()) {
		let raw: unknown;
		try {
			raw = JSON.parse(text);
		} catch {}
		if (!isPlainObject(raw))
			throw new Error(
				`${file} is not a valid JSON object; fix the file, then try again`,
			);
	}
	return parsePluginsFile(text);
}

export async function writePluginsFileAsync(
	data: PluginsFile,
	file = pluginsConfigPath(),
): Promise<void> {
	await readPluginsFileForEdit(file);
	const dir = dirname(file);
	await mkdir(dir, { recursive: true, mode: 0o700 });
	const tmp = join(
		dir,
		`.plugins.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`,
	);
	const body = `${JSON.stringify({ version: 1, plugins: data.plugins, ...(data.ui !== undefined ? { ui: data.ui } : {}) }, null, "\t")}\n`;
	try {
		await writeFile(tmp, body, { mode: 0o600 });
		await rename(tmp, file);
	} catch (err) {
		await rm(tmp, { force: true }).catch(() => {});
		throw err;
	}
}

export interface PlannedPlugin {
	id: PluginId;
	source:
		| { kind: "builtin" }
		| { kind: "npm"; package: string; version?: string }
		| { kind: "local"; path: string };
	enabled: boolean;
	config: Record<string, unknown>;
}

export interface PluginPlan {
	plugins: PlannedPlugin[];
	/** Explicit root UI id, null for "none", or undefined for automatic default (`web` then first rootCandidate). */
	rootUi: string | null | undefined;
}

function truthyEnv(val: string | undefined): boolean {
	return /^(1|true|yes|on)$/i.test(val?.trim() ?? "");
}

function falsyEnv(val: string | undefined): boolean {
	return /^(0|false|no|off)$/i.test(val?.trim() ?? "");
}

function envDisabledSet(env: NodeJS.ProcessEnv): Set<string> {
	const raw = env.PULSAR_PLUGINS_DISABLED ?? "";
	return new Set(
		raw
			.split(",")
			.map((s) => s.trim())
			.filter(Boolean),
	);
}

/**
 * Pure resolution of effective plugins and root UI from `plugins.json`, legacy
 * `settings.json`, and environment variables.
 */
export function resolvePluginPlan(
	file: PluginsFile,
	settings: Settings = {},
	env: NodeJS.ProcessEnv = process.env,
	opts: {
		disableBuiltins?: readonly string[];
		legacyRemoteMode?: "off" | "dev" | "tailscale";
	} = {},
): PluginPlan {
	const disabledEnv = envDisabledSet(env);
	const disabledOpt = new Set(opts.disableBuiltins ?? []);
	const noMesh = truthyEnv(env.PULSAR_NO_MESH);
	const noWeb = truthyEnv(env.PULSAR_NO_WEB);
	const on = (id: string, entry: PluginConfigEntry | undefined) =>
		entry?.enabled !== false && !disabledEnv.has(id) && !disabledOpt.has(id);
	const plugins: PlannedPlugin[] = [];

	// Built-in: web
	const webEntry = file.plugins.web;
	plugins.push({
		id: "web" as PluginId,
		source: { kind: "builtin" },
		enabled: on("web", webEntry) && !noWeb,
		config: { ...(webEntry?.config ?? {}) },
	});

	// Built-in: mesh
	const meshEntry = file.plugins.mesh;
	const envRemoteFlag = env.PULSAR_REMOTE?.trim();
	const envRemoteOn = truthyEnv(envRemoteFlag);
	const meshEnabled = on("mesh", meshEntry) && (!noMesh || envRemoteOn);
	const meshWanted =
		opts.legacyRemoteMode !== undefined
			? opts.legacyRemoteMode === "tailscale"
			: envRemoteOn ||
				(!falsyEnv(envRemoteFlag) &&
					(settings.remote === true || meshEntry?.config?.active === true));

	plugins.push({
		id: "mesh" as PluginId,
		source: { kind: "builtin" },
		enabled: meshEnabled,
		config: {
			...(meshEntry?.config ?? {}),
			active: meshEnabled && meshWanted,
		},
	});

	// Built-in: ssh, ports, artifacts (ssh & ports remain dormant until configured/used)
	for (const id of ["ssh", "ports", "artifacts"] as const) {
		const entry = file.plugins[id];
		plugins.push({
			id: id as PluginId,
			source: { kind: "builtin" },
			enabled: on(id, entry),
			config: { ...(entry?.config ?? {}) },
		});
	}

	// External plugins from plugins.json
	for (const [rawId, entry] of Object.entries(file.plugins)) {
		if (isBuiltinPluginId(rawId)) continue;
		const id = parsePluginId(rawId);
		if (!id) continue;
		const enabled = on(id, entry);
		if (entry.source === "local" && entry.path) {
			plugins.push({
				id,
				source: { kind: "local", path: entry.path },
				enabled,
				config: { ...(entry.config ?? {}) },
			});
		} else if (entry.package) {
			plugins.push({
				id,
				source: {
					kind: "npm",
					package: entry.package,
					...(entry.version ? { version: entry.version } : {}),
				},
				enabled,
				config: { ...(entry.config ?? {}) },
			});
		}
	}

	const rootUi =
		file.ui?.root === null
			? null
			: typeof file.ui?.root === "string" && parsePluginId(file.ui.root)
				? file.ui.root
				: undefined;

	return { plugins, rootUi };
}
