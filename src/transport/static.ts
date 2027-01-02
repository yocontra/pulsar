import { createHash } from "node:crypto";
import { readFile, stat as statFile } from "node:fs/promises";
import { extname, join, normalize, resolve, sep } from "node:path";

const MIME: Record<string, string> = {
	".html": "text/html; charset=utf-8",
	".js": "text/javascript; charset=utf-8",
	".mjs": "text/javascript; charset=utf-8",
	".css": "text/css; charset=utf-8",
	".json": "application/json",
	".webmanifest": "application/manifest+json",
	".svg": "image/svg+xml",
	".png": "image/png",
	".ico": "image/x-icon",
	".woff2": "font/woff2",
	".txt": "text/plain; charset=utf-8",
	".map": "application/json",
	".woff": "font/woff",
	".ttf": "font/ttf",
	".wasm": "application/wasm",
	".webp": "image/webp",
	".glb": "model/gltf-binary",
	".gltf": "model/gltf+json",
	".jpg": "image/jpeg",
	".jpeg": "image/jpeg",
	".gif": "image/gif",
	".avif": "image/avif",
	".ktx2": "image/ktx2",
	".hdr": "application/octet-stream",
	".mp3": "audio/mpeg",
	".ogg": "audio/ogg",
	".wav": "audio/wav",
	".mp4": "video/mp4",
	".webm": "video/webm",
	".bin": "application/octet-stream",
	".cjs": "text/javascript; charset=utf-8",
};

export const IMMUTABLE = "public, max-age=31536000, immutable";

export type Encoding = "br" | "gzip";
const SUFFIX: Record<Encoding, string> = { br: ".br", gzip: ".gz" };

export type StaticResponse = {
	status: number;
	headers: Record<string, string>;
	body: Uint8Array<ArrayBuffer> | string | null;
};

export function negotiate(
	accept: string | undefined,
	available: readonly Encoding[],
): Encoding | null {
	if (!accept || available.length === 0) return null;
	const q = new Map<string, number>();
	for (const part of accept.split(",")) {
		const [raw, ...params] = part.toLowerCase().split(";");
		const name = raw?.trim();
		if (!name) continue;
		let weight = 1;
		for (const p of params) {
			const m = /^\s*q\s*=\s*([0-9.]+)\s*$/.exec(p);
			if (m) weight = Number(m[1]);
		}
		if (Number.isFinite(weight)) q.set(name, Math.min(1, Math.max(0, weight)));
	}
	let best: Encoding | null = null;
	let bestQ = 0;
	for (const enc of ["br", "gzip"] as const) {
		if (!available.includes(enc)) continue;
		const w =
			q.get(enc) ??
			(enc === "gzip" ? q.get("x-gzip") : undefined) ??
			q.get("*") ??
			0;
		if (w > bestQ) {
			best = enc;
			bestQ = w;
		}
	}
	return best;
}

async function stat(p: string) {
	try {
		const s = await statFile(p);
		return s.isFile() ? s : null;
	} catch {
		return null;
	}
}

const text = (status: number, body: string): StaticResponse => ({
	status,
	headers: { "Content-Type": "text/plain; charset=utf-8" },
	body,
});

async function fromPrevious(
	previous: readonly string[],
	rel: string,
): Promise<[string, string] | null> {
	for (const root of previous) {
		const base = resolve(root);
		const file = under(base, rel);
		if (file?.startsWith(join(base, "_app") + sep) && (await stat(file)))
			return [base, file];
	}
	return null;
}

function under(base: string, rel: string): string | null {
	const file = resolve(base, normalize(`.${rel}`));
	return file === base || file.startsWith(base + sep) ? file : null;
}

const isBuildAsset = (rel: string) =>
	rel.startsWith("/_app/") &&
	extname(rel) !== "" &&
	!/\.html?$/i.test(rel) &&
	!rel.slice("/_app/".length).split("/").includes("..");

const DEFAULT_IMMUTABLE_PREFIXES = ["/_app/"] as const;

function isImmutableFile(
	base: string,
	file: string,
	prefixes: readonly string[],
): boolean {
	for (const p of prefixes) {
		const trimmed = p.replace(/^\/+|\/+$/g, "");
		if (trimmed && file.startsWith(join(base, trimmed) + sep)) return true;
	}
	return false;
}

interface ByteRange {
	start: number;
	end: number;
}

/** Bytes `first` to `last`, or null when they are not in the file. */
//@ verify
//@ requires Number.isSafeInteger(first) && Number.isSafeInteger(last) && Number.isSafeInteger(size) && size >= 0
//@ ensures \result !== null ==> 0 <= \result.start && \result.start <= \result.end && \result.end < size
//@ ensures \result !== null ==> \result.start === first && \result.end <= last
//@ ensures \result === null ==> first < 0 || first >= size || last < first
function rangeFrom(
	first: number,
	last: number,
	size: number,
): ByteRange | null {
	if (first < 0 || first >= size || last < first) return null;
	return { start: first, end: Math.min(last, size - 1) };
}

/** The last `count` bytes, or null when there are none. */
//@ verify
//@ requires Number.isSafeInteger(count) && Number.isSafeInteger(size) && count >= 0 && size >= 0
//@ ensures \result !== null ==> 0 <= \result.start && \result.start <= \result.end && \result.end === size - 1
//@ ensures \result !== null && count <= size ==> \result.start === size - count
//@ ensures \result === null ==> count <= 0 || size <= 0
function rangeOfLast(count: number, size: number): ByteRange | null {
	if (count <= 0 || size <= 0) return null;
	const end = size - 1;
	if (count >= size) return { start: 0, end };
	return { start: size - count, end };
}

function parseRange(
	header: string | undefined,
	size: number,
): ByteRange | "invalid" | null {
	if (!header) return null;
	const m = /^bytes=(\d*)-(\d*)$/i.exec(header.trim());
	if (!m) return null;
	const [, rawStart, rawEnd] = m;
	if ((!rawStart && !rawEnd) || !Number.isSafeInteger(size) || size < 0)
		return "invalid";
	if (!rawStart) {
		const suffix = Number(rawEnd);
		if (!Number.isFinite(suffix)) return "invalid";
		return rangeOfLast(Math.min(suffix, size), size) ?? "invalid";
	}
	const start = Number(rawStart);
	const end = rawEnd ? Number(rawEnd) : size - 1;
	if (!Number.isSafeInteger(start) || !Number.isFinite(end)) return "invalid";
	return rangeFrom(start, Math.min(end, size - 1), size) ?? "invalid";
}

type CachedVariant = {
	etag: string;
	body: Uint8Array<ArrayBuffer>;
};

type CachedStatic = {
	file: string;
	mime: string;
	immutable: boolean;
	mtimeMs: number;
	ctimeMs: number;
	size: number;
	ino: number;
	available: Encoding[];
	hasVariants: boolean;
	variants: Map<Encoding | "identity", CachedVariant>;
};

const STATIC_CACHE_MAX_ENTRIES = 512;
const STATIC_CACHE_MAX_BYTES = 32 * 1024 * 1024;
const staticCache = new Map<string, CachedStatic>();
let staticCacheBytes = 0;

function cacheDelete(key: string, entry: CachedStatic) {
	staticCache.delete(key);
	for (const v of entry.variants.values())
		staticCacheBytes -= v.body.byteLength;
}

function cacheSet(key: string, entry: CachedStatic) {
	const existing = staticCache.get(key);
	if (existing) cacheDelete(key, existing);
	let size = 0;
	for (const v of entry.variants.values()) size += v.body.byteLength;
	if (size > STATIC_CACHE_MAX_BYTES / 2) return;
	while (
		staticCache.size >= STATIC_CACHE_MAX_ENTRIES ||
		staticCacheBytes + size > STATIC_CACHE_MAX_BYTES
	) {
		const oldest = staticCache.keys().next().value;
		if (oldest === undefined) break;
		const old = staticCache.get(oldest)!;
		cacheDelete(oldest, old);
	}
	staticCache.set(key, entry);
	staticCacheBytes += size;
}

function toUint8(buf: Buffer): Uint8Array<ArrayBuffer> {
	return new Uint8Array(
		buf.buffer as ArrayBuffer,
		buf.byteOffset,
		buf.byteLength,
	);
}

function etagMatches(inm: string | undefined, etag: string): boolean {
	if (!inm) return false;
	return (
		inm.trim() === "*" ||
		inm.split(",").some((t) => t.trim().replace(/^W\//, "") === etag)
	);
}

async function loadVariant(
	file: string,
	immutable: boolean,
	enc: Encoding | null,
	knownStat?: NonNullable<Awaited<ReturnType<typeof stat>>> | null,
): Promise<CachedVariant> {
	const buf = await readFile(enc ? file + SUFFIX[enc] : file);
	const st = immutable
		? (knownStat ?? (await stat(enc ? file + SUFFIX[enc] : file)))
		: null;
	const tag = st
		? `${st.size.toString(36)}-${Math.trunc(st.mtimeMs).toString(36)}`
		: createHash("sha1").update(buf).digest("base64url").slice(0, 22);
	return { etag: `"${tag}${enc ? `-${enc}` : ""}"`, body: toUint8(buf) };
}

function respondStatic(
	c: { mime: string; immutable: boolean; hasVariants: boolean },
	enc: Encoding | null,
	variant: CachedVariant,
	ifNoneMatch?: string,
): StaticResponse {
	const headers: Record<string, string> = {
		"Content-Type": c.mime,
		"Cache-Control": c.immutable ? IMMUTABLE : "no-cache",
		ETag: variant.etag,
	};
	if (c.hasVariants) headers.Vary = "Accept-Encoding";
	if (enc) headers["Content-Encoding"] = enc;
	if (etagMatches(ifNoneMatch, variant.etag))
		return { status: 304, headers, body: null };
	headers["Content-Length"] = String(variant.body.byteLength);
	return { status: 200, headers, body: variant.body };
}

export interface StaticRequestOptions {
	acceptEncoding?: string;
	ifNoneMatch?: string;
	accept?: string;
	range?: string;
	spa?: boolean;
	immutablePrefixes?: readonly string[];
}

export async function serveStatic(
	root: string,
	path: string,
	req: StaticRequestOptions = {},
	previous: readonly string[] = [],
): Promise<StaticResponse> {
	let rel: string;
	try {
		rel = decodeURIComponent(path);
	} catch {
		return text(400, "bad path");
	}
	if (rel.includes("\0")) return text(400, "bad path");
	let base = resolve(root);
	let file = under(base, rel);
	if (!file) return text(404, "not found");

	const spa = req.spa !== false;
	const immutablePrefixes = req.immutablePrefixes ?? DEFAULT_IMMUTABLE_PREFIXES;
	const wantsHtml = Boolean(req.accept?.includes("text/html"));

	// Handle HTTP Range requests directly without polluting the full-file cache.
	if (req.range) {
		let rangeFile: string | null = (await stat(file)) ? file : null;
		if (!rangeFile && (await stat(join(file, "index.html"))))
			rangeFile = join(file, "index.html");
		if (rangeFile) {
			const st = await stat(rangeFile);
			if (st) {
				const r = parseRange(req.range, st.size);
				if (r === "invalid") {
					return {
						status: 416,
						headers: { "Content-Range": `bytes */${st.size}` },
						body: "",
					};
				}
				if (r) {
					const buf = await readFile(rangeFile);
					const slice = toUint8(buf.subarray(r.start, r.end + 1));
					return {
						status: 206,
						headers: {
							"Content-Type":
								MIME[extname(rangeFile).toLowerCase()] ??
								"application/octet-stream",
							"Accept-Ranges": "bytes",
							"Content-Range": `bytes ${r.start}-${r.end}/${st.size}`,
							"Content-Length": String(slice.byteLength),
							"Cache-Control": isImmutableFile(
								base,
								rangeFile,
								immutablePrefixes,
							)
								? IMMUTABLE
								: "no-cache",
						},
						body: slice,
					};
				}
			}
		}
	}

	const cacheKey =
		previous.length > 0
			? `${base}\u0000${previous.join("\u0001")}\u0000${rel}`
			: `${base}\u0000${rel}`;
	const cached = staticCache.get(cacheKey);
	if (cached) {
		let valid = cached.immutable;
		if (!valid) {
			const s = await stat(cached.file);
			valid =
				!!s &&
				s.mtimeMs === cached.mtimeMs &&
				s.ctimeMs === cached.ctimeMs &&
				s.size === cached.size &&
				s.ino === cached.ino;
		}
		if (valid) {
			const enc = negotiate(req.acceptEncoding, cached.available);
			const key: Encoding | "identity" = enc ?? "identity";
			let variant = cached.variants.get(key);
			// The encoding of the bytes in `variant`, also when the variant does
			// not fit the cache budget and is not stored.
			let served = enc;
			if (!variant) {
				const s = enc ? await stat(cached.file + SUFFIX[enc]) : null;
				if (enc && (!s || s.mtimeMs < cached.mtimeMs)) {
					variant = cached.variants.get("identity");
					served = null;
				} else {
					variant = await loadVariant(cached.file, cached.immutable, enc, s);
					if (
						staticCacheBytes + variant.body.byteLength <=
						STATIC_CACHE_MAX_BYTES
					) {
						cached.variants.set(key, variant);
						staticCacheBytes += variant.body.byteLength;
					}
				}
			}
			if (variant)
				return respondStatic(cached, served, variant, req.ifNoneMatch);
		} else cacheDelete(cacheKey, cached);
	}

	if (!(await stat(file))) {
		const old = isBuildAsset(rel) ? await fromPrevious(previous, rel) : null;
		if (old) [base, file] = old;
		else if (await stat(join(file, "index.html")))
			file = join(file, "index.html");
		else if (spa && (!extname(file) || wantsHtml))
			file = join(base, "index.html");
		else return text(404, "not found");
	}
	const src = await stat(file);
	if (!src) return text(404, "not found");

	const immutable = isImmutableFile(base, file, immutablePrefixes);
	const variants = new Map<
		Encoding,
		NonNullable<Awaited<ReturnType<typeof stat>>>
	>();
	for (const enc of ["br", "gzip"] as const) {
		const s = await stat(file + SUFFIX[enc]);
		if (s && s.mtimeMs >= src.mtimeMs) variants.set(enc, s);
	}
	const available = [...variants.keys()];
	const enc = negotiate(req.acceptEncoding, available);
	const variant = await loadVariant(
		file,
		immutable,
		enc,
		enc ? variants.get(enc) : src,
	);
	const entry: CachedStatic = {
		file,
		mime: MIME[extname(file).toLowerCase()] ?? "application/octet-stream",
		immutable,
		mtimeMs: src.mtimeMs,
		ctimeMs: src.ctimeMs,
		size: src.size,
		ino: src.ino,
		available,
		hasVariants: variants.size > 0,
		variants: new Map([[enc ?? "identity", variant]]),
	};
	// Windows can retain all stat fields across same-size rewrites. Read mutable
	// files again so their content hash and response body stay in sync.
	if (entry.immutable || process.platform !== "win32")
		cacheSet(cacheKey, entry);
	return respondStatic(entry, enc, variant, req.ifNoneMatch);
}
