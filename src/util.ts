import {
	chmod,
	mkdir,
	open,
	rename,
	rm,
	stat,
	writeFile,
} from "node:fs/promises";
import { dirname } from "node:path";
import { exec, type Lane } from "./exec.ts";

export function newer(a: string, b: string): boolean {
	const parse = (v: string) => {
		const [core, pre] = v.split("-", 2);
		return {
			nums: (core ?? "").split(".").map((n) => Number(n) || 0),
			pre: pre ?? null,
		};
	};
	const x = parse(a);
	const y = parse(b);
	for (let i = 0; i < 3; i++) {
		const d = (x.nums[i] ?? 0) - (y.nums[i] ?? 0);
		if (d !== 0) return d > 0;
	}
	if (x.pre === y.pre) return false;
	if (x.pre === null) return true;
	if (y.pre === null) return false;
	return x.pre > y.pre;
}

async function sliceAsync(
	file: string,
	len: number,
	from: number | "end",
): Promise<string> {
	try {
		const fh = await open(file, "r");
		try {
			const size = (await fh.stat()).size;
			const n = Math.min(size, len);
			const buf = Buffer.alloc(n);
			await fh.read(buf, 0, n, from === "end" ? size - n : from);
			return buf.toString("utf8");
		} finally {
			await fh.close();
		}
	} catch {
		return "";
	}
}

export function tailAsync(file: string, bytes = 96 * 1024): Promise<string> {
	return sliceAsync(file, bytes, "end");
}

export function headAsync(file: string, bytes = 256 * 1024): Promise<string> {
	return sliceAsync(file, bytes, 0);
}

export async function statAsync(
	file: string,
): Promise<{ size: number; mtimeMs: number } | null> {
	try {
		const s = await stat(file);
		return { size: s.size, mtimeMs: s.mtimeMs };
	} catch {
		return null;
	}
}

export function lastModel(text: string): string | null {
	const re = /"model(?:Id)?"\s*:\s*"([^"<>]+)"/g;
	let found: string | null = null;
	for (let m = re.exec(text); m; m = re.exec(text)) found = m[1] ?? found;
	if (!found) return null;
	const slash = found.lastIndexOf("/");
	return slash >= 0 ? found.slice(slash + 1) || found : found;
}

export async function run(
	cmd: string,
	args: string[],
	timeoutMs = 20_000,
	lane: Lane = "user",
): Promise<string> {
	const r = await exec(cmd, args, { timeoutMs, lane });
	if (r.ok) return r.stdout;
	throw new Error(`${cmd} failed: ${r.error ?? "unknown error"}`);
}

export function shQuote(s: string): string {
	return `'${s.replaceAll("'", "'\\''")}'`;
}

export function clean(v: string, max: number): string {
	return v
		.replace(
			// biome-ignore lint/suspicious/noControlCharactersInRegex: removing control characters is the point
			/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]/g,
			"",
		)
		.slice(0, max);
}

export function claudeProjectSlug(cwd: string): string {
	return cwd.replace(/[^a-zA-Z0-9]/g, "-");
}

export function parseJsonSafe<T = unknown>(text: string): T | null {
	try {
		return JSON.parse(text) as T;
	} catch {
		return null;
	}
}

export async function writeFileAtomic(
	path: string,
	data: string | Uint8Array,
	opts?: { mode?: number; dirMode?: number },
): Promise<void> {
	await mkdir(
		dirname(path),
		opts?.dirMode !== undefined
			? { recursive: true, mode: opts.dirMode }
			: { recursive: true },
	);
	const mode = opts?.mode ?? 0o600;
	const tmp = `${path}.tmp-${process.pid}-${crypto.randomUUID()}`;
	try {
		await writeFile(tmp, data, {
			mode,
			flag: "wx",
			...(typeof data === "string" ? { encoding: "utf8" } : {}),
		});
		if (opts?.mode !== undefined) await chmod(tmp, mode).catch(() => {});
		await rename(tmp, path);
	} catch (err) {
		await rm(tmp, { force: true }).catch(() => {});
		throw err;
	}
}

export function defined<T extends Record<string, unknown>>(
	obj: T,
): { [K in keyof T]?: Exclude<T[K], undefined> } {
	const out: Record<string, unknown> = {};
	for (const [k, v] of Object.entries(obj)) {
		if (v !== undefined) out[k] = v;
	}
	return out as { [K in keyof T]?: Exclude<T[K], undefined> };
}

export class BoundedMap<K, V> extends Map<K, V> {
	private readonly maxEntries: number;

	constructor(maxEntries: number) {
		super();
		this.maxEntries = Math.max(1, maxEntries);
	}

	override get(key: K): V | undefined {
		if (!super.has(key)) return undefined;
		const val = super.get(key) as V;
		super.delete(key);
		super.set(key, val);
		return val;
	}

	override set(key: K, value: V): this {
		if (super.has(key)) super.delete(key);
		else {
			while (this.size >= this.maxEntries) {
				const oldest = this.keys().next();
				if (oldest.done) break;
				super.delete(oldest.value);
			}
		}
		return super.set(key, value);
	}
}

export function safeJsonParse<T = unknown>(raw: unknown): T | null {
	if (typeof raw !== "string" || !raw) return null;
	try {
		return JSON.parse(raw) as T;
	} catch {
		return null;
	}
}

export type Json = Record<string, unknown>;

export const obj = (v: unknown): Json | null =>
	v && typeof v === "object" && !Array.isArray(v) ? (v as Json) : null;

export const fin = (v: unknown) =>
	typeof v === "number" && Number.isFinite(v) ? v : null;

export const count = (v: unknown) =>
	typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : null;
