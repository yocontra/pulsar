import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { isAbsolute, join, normalize, resolve, sep } from "node:path";
import { pluginDataDir } from "../paths.ts";
import type { PluginId, PluginStorageApi } from "../plugin-sdk.ts";

const MAX_STORAGE_BYTES = 10 * 1024 * 1024;

function checkKey(key: string): string {
	if (!key || typeof key !== "string") {
		throw new Error("plugin storage key must be a non-empty string");
	}
	if (key.includes("\0") || key.includes("/") || key.includes("\\")) {
		throw new Error(`invalid plugin storage key "${key}"`);
	}
	if (key === "." || key === ".." || key.includes("..")) {
		throw new Error(`invalid plugin storage key "${key}"`);
	}
	if (isAbsolute(key) || normalize(key) !== key) {
		throw new Error(`invalid plugin storage key "${key}"`);
	}
	return key;
}

export function createPluginStorage(
	pluginId: PluginId,
	baseDirOverride?: string,
): PluginStorageApi {
	const root = resolve(baseDirOverride ?? pluginDataDir(pluginId));

	const ensureRoot = async () => {
		await mkdir(root, { recursive: true, mode: 0o700 });
		return root;
	};

	const fileFor = (key: string): string => {
		const safe = checkKey(key);
		const full = resolve(root, safe);
		if (!full.startsWith(root + sep)) {
			throw new Error(`storage path escapes plugin dir: "${key}"`);
		}
		return full;
	};

	const writeText = async (key: string, value: string): Promise<void> => {
		const bytes = Buffer.byteLength(value, "utf8");
		if (bytes > MAX_STORAGE_BYTES) {
			throw new Error(
				`plugin storage value for "${key}" exceeds ${MAX_STORAGE_BYTES} bytes`,
			);
		}
		const target = fileFor(key);
		await ensureRoot();
		const tmp = join(
			root,
			`.${pluginId}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`,
		);
		try {
			await writeFile(tmp, value, { encoding: "utf8", mode: 0o600 });
			await rename(tmp, target);
		} catch (err) {
			await rm(tmp, { force: true }).catch(() => {});
			throw err;
		}
	};

	const readText = async (key: string): Promise<string | null> => {
		const target = fileFor(key);
		try {
			return await readFile(target, "utf8");
		} catch {
			return null;
		}
	};

	return {
		dir: ensureRoot,
		readText,
		writeText,
		async readJson<T = unknown>(key: string, fallback: T): Promise<T> {
			const raw = await readText(key);
			if (raw === null) return fallback;
			try {
				return JSON.parse(raw) as T;
			} catch {
				return fallback;
			}
		},
		async writeJson(key: string, value: unknown): Promise<void> {
			await writeText(key, `${JSON.stringify(value, null, "\t")}\n`);
		},
		async delete(key: string): Promise<boolean> {
			const target = fileFor(key);
			try {
				await rm(target);
				return true;
			} catch {
				return false;
			}
		},
	};
}
