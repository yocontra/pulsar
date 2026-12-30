import { access, readFile, stat } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { pluginsDir } from "../paths.ts";
import type { PulsarPlugin } from "../plugin-sdk.ts";
import type { PlannedPlugin } from "./config.ts";
import { ensurePulsarPluginResolver } from "./module-hook.ts";

export function validateLoadedPlugin(
	mod: unknown,
	expectedId?: string,
): PulsarPlugin {
	const candidate =
		mod && typeof mod === "object"
			? "default" in mod
				? (mod as { default: unknown }).default
				: "plugin" in mod
					? (mod as { plugin: unknown }).plugin
					: mod
			: null;
	if (!candidate || typeof candidate !== "object") {
		throw new Error("plugin module does not export a plugin object");
	}
	const p = candidate as Record<string, unknown>;
	if (typeof p.id !== "string" || !p.id) {
		throw new Error("plugin export is missing a string `id`");
	}
	if (expectedId && p.id !== expectedId) {
		throw new Error(
			`plugin id mismatch: configured "${expectedId}", module exports "${p.id}"`,
		);
	}
	if (p.daemon !== undefined && typeof p.daemon !== "function") {
		throw new Error(`plugin "${p.id}" field "daemon" must be a function`);
	}
	if (p.commands !== undefined && !Array.isArray(p.commands)) {
		throw new Error(`plugin "${p.id}" field "commands" must be an array`);
	}
	return p as unknown as PulsarPlugin;
}

async function fileExists(p: string): Promise<boolean> {
	try {
		await access(p);
		return true;
	} catch {
		return false;
	}
}

export async function resolveEntryFromDir(dir: string): Promise<string> {
	const pkgPath = join(dir, "package.json");
	if (await fileExists(pkgPath)) {
		const raw = JSON.parse(await readFile(pkgPath, "utf8")) as {
			main?: string;
			module?: string;
			exports?: unknown;
		};
		const pickExport = (exp: unknown): string | null => {
			if (typeof exp === "string") return exp;
			if (exp && typeof exp === "object") {
				const o = exp as Record<string, unknown>;
				if (typeof o["."] === "string") return o["."];
				if (o["."] && typeof o["."] === "object") {
					const dot = o["."] as Record<string, unknown>;
					for (const k of ["import", "default", "node"]) {
						if (typeof dot[k] === "string") return dot[k];
					}
				}
				for (const k of ["import", "default", "node"]) {
					if (typeof o[k] === "string") return o[k];
				}
			}
			return null;
		};
		const rel = pickExport(raw.exports) ?? raw.module ?? raw.main ?? "index.js";
		const resolved = resolve(dir, rel);
		if (await fileExists(resolved)) return resolved;
	}
	for (const fallback of [
		"index.js",
		"index.mjs",
		"index.ts",
		"dist/index.js",
		"src/index.ts",
	]) {
		const candidate = join(dir, fallback);
		if (await fileExists(candidate)) return candidate;
	}
	throw new Error(`no plugin entrypoint found in ${dir}`);
}

export async function resolvePluginEntry(
	source: PlannedPlugin["source"],
): Promise<string | null> {
	if (source.kind === "builtin") return null;
	if (source.kind === "local") {
		const abs = isAbsolute(source.path) ? source.path : resolve(source.path);
		const st = await stat(abs);
		return st.isDirectory() ? resolveEntryFromDir(abs) : abs;
	}
	const pkgDir = join(pluginsDir(), "node_modules", source.package);
	return resolveEntryFromDir(pkgDir);
}

export async function loadPluginModule(
	planned: PlannedPlugin,
	opts: {
		bustCache?: boolean;
		builtinLoader?: (id: string) => Promise<PulsarPlugin>;
	} = {},
): Promise<{ plugin: PulsarPlugin; entryPath: string | null }> {
	if (planned.source.kind === "builtin") {
		if (opts.builtinLoader) {
			return {
				plugin: await opts.builtinLoader(planned.id),
				entryPath: null,
			};
		}
		if (planned.id === "web") {
			const mod = await import("./builtin/web/daemon.ts");
			return { plugin: mod.webPlugin, entryPath: null };
		}
		if (planned.id === "mesh") {
			const mod = await import("./builtin/mesh/daemon.ts");
			return { plugin: mod.meshPlugin, entryPath: null };
		}
		if (planned.id === "ssh") {
			const mod = await import("./builtin/ssh/daemon.ts");
			return { plugin: mod.sshPlugin, entryPath: null };
		}
		if (planned.id === "ports") {
			const mod = await import("./builtin/ports/daemon.ts");
			return { plugin: mod.portsPlugin, entryPath: null };
		}
		if (planned.id === "artifacts") {
			const mod = await import("./builtin/artifacts/daemon.ts");
			return { plugin: mod.artifactsPlugin, entryPath: null };
		}
		throw new Error(`unknown built-in plugin "${planned.id}"`);
	}

	ensurePulsarPluginResolver();
	const entry = await resolvePluginEntry(planned.source);
	if (!entry) throw new Error(`could not resolve plugin "${planned.id}"`);
	const st = await stat(entry).catch(() => null);
	const url = pathToFileURL(entry).href;
	const importUrl = opts.bustCache
		? `${url}?t=${st ? Math.trunc(st.mtimeMs) : Date.now()}-${Date.now()}`
		: url;
	const mod = await import(importUrl);
	return {
		plugin: validateLoadedPlugin(mod, planned.id),
		entryPath: entry,
	};
}
