/**
 * CLI-only plugin installer, manager, and manifest-cache writer.
 * NEVER imported from daemon, MCP, extension, or hook runtime paths.
 */

import { spawn } from "node:child_process";
import {
	existsSync,
	lstatSync,
	mkdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { runningClient, sayHello } from "../cli/shared.ts";
import { pluginManifestCachePath, pluginsDir } from "../paths.ts";
import { type PluginCommand, parsePluginId } from "../plugin-sdk.ts";
import { platformCommandAsync } from "../win-command.ts";
import {
	isBuiltinPluginId,
	type PluginsFile,
	readPluginsFileAsync,
	readPluginsFileForEdit,
	writePluginsFileAsync,
} from "./config.ts";
import { loadPluginModule, resolvePluginEntry } from "./loader.ts";

export interface CachedCommandMeta {
	pluginId: string;
	entryPath: string | null;
	name: string;
	alias?: string;
	synopsis: string;
	summary: string;
	usage: string;
	hidden?: boolean;
}

export interface ManifestCache {
	version: 1;
	commands: CachedCommandMeta[];
}

export function readManifestCacheSync(): ManifestCache {
	// sync-ok: CLI only
	try {
		const raw = JSON.parse(
			readFileSync(pluginManifestCachePath(), "utf8"),
		) as Partial<ManifestCache>;
		if (Array.isArray(raw.commands)) {
			return { version: 1, commands: raw.commands };
		}
	} catch {}
	return { version: 1, commands: [] };
}

function writeManifestCacheSync(cache: ManifestCache) {
	const file = pluginManifestCachePath();
	// sync-ok: CLI only
	mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
	// sync-ok: CLI only
	writeFileSync(file, `${JSON.stringify(cache, null, "\t")}\n`, {
		mode: 0o600,
	});
}

function pulsarPackageRoot(): string | null {
	let dir = dirname(fileURLToPath(import.meta.url));
	for (let i = 0; i < 6; i++) {
		// sync-ok: CLI only
		if (existsSync(join(dir, "package.json"))) {
			try {
				// sync-ok: CLI only
				const pkg = JSON.parse(
					readFileSync(join(dir, "package.json"), "utf8"),
				) as {
					name?: string;
				};
				if (pkg.name === "pulsar") return dir;
			} catch {}
		}
		const parent = dirname(dir);
		if (parent === dir) break;
		dir = parent;
	}
	return null;
}

function ensurePulsarSymlink() {
	const pkgRoot = pulsarPackageRoot();
	if (!pkgRoot) return;
	const nm = join(pluginsDir(), "node_modules");
	// sync-ok: CLI only
	mkdirSync(nm, { recursive: true, mode: 0o700 });
	const link = join(nm, "pulsar");
	try {
		// sync-ok: CLI only
		lstatSync(link);
		// sync-ok: CLI only
		rmSync(link, { recursive: true, force: true });
	} catch {}
	try {
		// sync-ok: CLI only
		symlinkSync(pkgRoot, link, "dir");
	} catch {}
}

async function runProcess(
	cmd: string,
	args: string[],
	cwd: string,
): Promise<{ ok: boolean; stdout: string; stderr: string }> {
	// npm is npm.cmd on Windows, which spawn cannot start by itself.
	const run = await platformCommandAsync(cmd, args, { cwd });
	return new Promise((done) => {
		const child = spawn(run.cmd, run.args, {
			windowsHide: true,
			...(run.windowsVerbatimArguments && { windowsVerbatimArguments: true }),
			cwd,
			stdio: ["ignore", "pipe", "pipe"],
			env: process.env,
		});
		let stdout = "";
		let stderr = "";
		child.stdout.on("data", (c) => (stdout += String(c)));
		child.stderr.on("data", (c) => (stderr += String(c)));
		child.on("error", (err) =>
			done({ ok: false, stdout, stderr: err.message }),
		);
		child.on("close", (code) => done({ ok: code === 0, stdout, stderr }));
	});
}

function packageNameFromSpec(spec: string): string {
	if (spec.startsWith("@")) {
		const slash = spec.indexOf("/");
		const at = spec.indexOf("@", slash + 1);
		return at > 0 ? spec.slice(0, at) : spec;
	}
	const at = spec.indexOf("@");
	return at > 0 ? spec.slice(0, at) : spec;
}

function isLocalSpec(spec: string): boolean {
	return (
		spec.startsWith("./") ||
		spec.startsWith("../") ||
		spec.startsWith("/") ||
		spec.startsWith("file:") ||
		isAbsolute(spec)
	);
}

function validateNpmSpec(spec: string): string {
	const trimmed = spec.trim();
	if (!trimmed || trimmed.startsWith("-")) {
		throw new Error(`invalid npm package spec "${spec}"`);
	}
	return trimmed;
}

export async function refreshManifestCache(
	file?: PluginsFile,
): Promise<ManifestCache> {
	const cur = file ?? (await readPluginsFileAsync());
	const commands: CachedCommandMeta[] = [];
	for (const [id, entry] of Object.entries(cur.plugins)) {
		if (isBuiltinPluginId(id) || entry.enabled === false) continue;
		const pid = parsePluginId(id);
		if (!pid) continue;
		const source =
			entry.source === "local" && entry.path
				? ({ kind: "local", path: entry.path } as const)
				: entry.package
					? ({ kind: "npm", package: entry.package } as const)
					: null;
		if (!source) continue;
		try {
			const { plugin, entryPath } = await loadPluginModule(
				{ id: pid, source, enabled: true, config: entry.config ?? {} },
				{ bustCache: true },
			);
			for (const c of (plugin.commands ?? []) as readonly PluginCommand[]) {
				commands.push({
					pluginId: pid,
					entryPath,
					name: c.name,
					...(c.alias ? { alias: c.alias } : {}),
					synopsis: c.synopsis,
					summary: c.summary,
					usage: c.usage,
					...(c.hidden ? { hidden: true } : {}),
				});
			}
		} catch {
			// Skip broken plugins from help cache so CLI stays usable.
		}
	}
	const cache: ManifestCache = { version: 1, commands };
	writeManifestCacheSync(cache);
	return cache;
}

async function notifyDaemon(
	method: string,
	params: Record<string, unknown>,
): Promise<boolean> {
	const client = await runningClient();
	if (!client) return false;
	try {
		await sayHello(client);
		await client.call(method, params);
		return true;
	} catch {
		return false;
	} finally {
		client.close();
	}
}

export async function installPlugin(spec: string): Promise<{
	id: string;
	name: string;
	source: "local" | "npm";
	reloaded: boolean;
}> {
	await readPluginsFileForEdit();
	const dir = pluginsDir();
	// sync-ok: CLI only
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	ensurePulsarSymlink();

	let source:
		| { kind: "local"; path: string }
		| { kind: "npm"; package: string };
	if (isLocalSpec(spec)) {
		const rawPath = spec.startsWith("file:") ? fileURLToPath(spec) : spec;
		// sync-ok: CLI only
		const abs = realpathSync(resolve(rawPath));
		source = { kind: "local", path: abs };
	} else {
		const safeSpec = validateNpmSpec(spec);
		const pkgJson = join(dir, "package.json");
		// sync-ok: CLI only
		if (!existsSync(pkgJson)) {
			// sync-ok: CLI only
			writeFileSync(
				pkgJson,
				`${JSON.stringify({ name: "pulsar-plugins", private: true }, null, "\t")}\n`,
				{ mode: 0o600 },
			);
		}
		const res = await runProcess(
			"npm",
			[
				"install",
				"--no-audit",
				"--no-fund",
				"--ignore-scripts",
				"--prefix",
				dir,
				"--",
				safeSpec,
			],
			dir,
		);
		if (!res.ok) {
			throw new Error(
				`npm install failed: ${res.stderr.trim() || res.stdout.trim()}`,
			);
		}
		ensurePulsarSymlink();
		source = { kind: "npm", package: packageNameFromSpec(safeSpec) };
	}

	const entryPath = await resolvePluginEntry(source);
	if (!entryPath) throw new Error(`could not locate entrypoint for "${spec}"`);

	const { plugin } = await loadPluginModule(
		{
			id: "temp" as never,
			source,
			enabled: true,
			config: {},
		},
		{ bustCache: true },
	).catch(async () => {
		// Re-load without expectedId mismatch check to discover exported id.
		const { pathToFileURL } = await import("node:url");
		const { ensurePulsarPluginResolver } = await import("./module-hook.ts");
		const { validateLoadedPlugin } = await import("./loader.ts");
		ensurePulsarPluginResolver();
		const mod = await import(
			`${pathToFileURL(entryPath).href}?t=${Date.now()}`
		);
		return { plugin: validateLoadedPlugin(mod), entryPath };
	});

	const id = parsePluginId(plugin.id);
	if (!id) throw new Error(`plugin exports invalid id "${plugin.id}"`);
	if (isBuiltinPluginId(id)) {
		throw new Error(`cannot install plugin with reserved built-in id "${id}"`);
	}

	const file = await readPluginsFileForEdit();
	file.plugins[id] = {
		enabled: true,
		source: source.kind,
		...(source.kind === "local"
			? { path: source.path }
			: { package: source.package }),
		...(plugin.version ? { version: plugin.version } : {}),
		config: file.plugins[id]?.config ?? {},
	};
	await writePluginsFileAsync(file);
	await refreshManifestCache(file);
	const reloaded = await notifyDaemon("plugins.reload", { id });
	return {
		id,
		name: plugin.name ?? id,
		source: source.kind,
		reloaded,
	};
}

export async function uninstallPlugin(
	id: string,
): Promise<{ removed: boolean; reloaded: boolean }> {
	if (isBuiltinPluginId(id)) {
		throw new Error(
			`Built-in plugin "${id}" cannot be uninstalled. Use \`pulsar plugin disable ${id}\` instead.`,
		);
	}
	const file = await readPluginsFileForEdit();
	const entry = file.plugins[id];
	if (!entry) return { removed: false, reloaded: false };
	if (entry.source === "npm" && entry.package) {
		const dir = pluginsDir();
		// sync-ok: CLI only
		if (existsSync(join(dir, "package.json"))) {
			const res = await runProcess(
				"npm",
				[
					"uninstall",
					"--no-audit",
					"--no-fund",
					"--prefix",
					dir,
					"--",
					entry.package,
				],
				dir,
			);
			if (!res.ok)
				throw new Error(
					`npm uninstall failed: ${res.stderr.trim() || res.stdout.trim()}`,
				);
		}
	}
	delete file.plugins[id];
	if (file.ui?.root === id) {
		file.ui = { ...file.ui, root: undefined };
	}
	await writePluginsFileAsync(file);
	await refreshManifestCache(file);
	const reloaded = await notifyDaemon("plugins.reload", {});
	return { removed: true, reloaded };
}

export async function setPluginEnabled(id: string, enabled: boolean) {
	const pid = parsePluginId(id);
	if (!pid) throw new Error(`invalid plugin id "${id}"`);
	const file = await readPluginsFileForEdit();
	const existing = file.plugins[pid];
	if (!isBuiltinPluginId(pid) && !existing) {
		throw new Error(`plugin "${pid}" is not installed`);
	}
	file.plugins[pid] = {
		...(existing ?? {}),
		...(isBuiltinPluginId(pid) ? { source: "builtin" } : {}),
		enabled,
	};
	await writePluginsFileAsync(file);
	await refreshManifestCache(file);
	await notifyDaemon(enabled ? "plugins.enable" : "plugins.disable", {
		id: pid,
	});
}

export async function setRootUiPlugin(target: string | null) {
	if (target !== null && !parsePluginId(target)) {
		throw new Error(`invalid plugin id "${target}"`);
	}
	const file = await readPluginsFileForEdit();
	file.ui = { ...(file.ui ?? {}), root: target };
	await writePluginsFileAsync(file);
	await notifyDaemon("plugins.ui", { id: target });
}

export async function configurePlugin(
	id: string,
	key?: string,
	rawValue?: string,
): Promise<Record<string, unknown>> {
	const pid = parsePluginId(id);
	if (!pid) throw new Error(`invalid plugin id "${id}"`);
	const file = await readPluginsFileForEdit();
	const existing =
		file.plugins[pid] ??
		(isBuiltinPluginId(pid) ? { source: "builtin" as const } : undefined);
	if (!existing) throw new Error(`plugin "${pid}" is not installed`);
	const cfg = { ...(existing.config ?? {}) };
	if (!key) return cfg;
	if (rawValue === undefined) {
		return { [key]: cfg[key] };
	}
	let parsed: unknown = rawValue;
	try {
		parsed = JSON.parse(rawValue);
	} catch {}
	cfg[key] = parsed;
	file.plugins[pid] = { ...existing, config: cfg };
	await writePluginsFileAsync(file);
	await notifyDaemon("plugins.reload", { id: pid });
	return cfg;
}
