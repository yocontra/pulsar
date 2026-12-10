import { createHash } from "node:crypto";
import { readFile, stat as statFile } from "node:fs/promises";
import { extname, join, normalize, resolve, sep } from "node:path";

/**
 * The built app's static files (dist/web), shared by the daemon
 * (src/transport/http.ts) and the e2e mock (web/mock/server.ts).
 *
 * - Precompressed `.br` / `.gz` siblings (web/scripts/finish-dist.ts) are
 *   served by Accept-Encoding, with `Vary: Accept-Encoding`. A sibling older
 *   than its source is ignored.
 * - A strong ETag per variant (content hash outside `/_app/`); `If-None-Match` answers 304.
 * - Hashed build assets (`/_app/`) are immutable for a year; everything else
 *   (HTML, sw.js, boot.js, the manifest) is `no-cache` and revalidates.
 * - App routes (no extension) get `index.html`.
 * - A hashed build asset missing from `root` comes from `previous` (older
 *   installed builds, newest first) when one has it: a page that still runs
 *   an older build (an open tab, a shell the service worker served from its
 *   cache) can still load its own lazy chunks after a deploy. Only `/_app/`
 *   files: HTML, sw.js and boot.js always come from `root`.
 */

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
};

export const IMMUTABLE = "public, max-age=31536000, immutable";

export type Encoding = "br" | "gzip";
const SUFFIX: Record<Encoding, string> = { br: ".br", gzip: ".gz" };

export type StaticResponse = {
	status: number;
	headers: Record<string, string>;
	body: Uint8Array<ArrayBuffer> | string | null;
};

/**
 * The best of `available` that `accept` (an Accept-Encoding header) allows:
 * highest q wins, br before gzip on a tie; `*` covers unlisted codings;
 * q=0 refuses. Null means identity.
 */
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

/** The first older build that has `rel`: [its root, the file]. */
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

/** `rel` (a decoded URL path) under `base`; null when it escapes `base`. */
function under(base: string, rel: string): string | null {
	const file = resolve(base, normalize(`.${rel}`));
	return file === base || file.startsWith(base + sep) ? file : null;
}

/** A hashed build asset: a file under `/_app/`, never HTML. */
const isBuildAsset = (rel: string) =>
	rel.startsWith("/_app/") &&
	extname(rel) !== "" &&
	!/\.html?$/i.test(rel) &&
	!rel.slice("/_app/".length).split("/").includes("..");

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

/** Serves `path` (the URL path, still percent-encoded) from `root`. */
export async function serveStatic(
	root: string,
	path: string,
	req: { acceptEncoding?: string; ifNoneMatch?: string } = {},
	/** Older builds' roots, newest first: see the file comment. */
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

	const cacheKey =
		previous.length > 0
			? `${base}\u0000${previous.join("\u0001")}\u0000${rel}`
			: `${base}\u0000${rel}`;
	const cached = staticCache.get(cacheKey);
	if (cached) {
		// Immutable build assets (`/_app/`) under the same build root need zero syscalls on hit.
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
			const variantKey: Encoding | "identity" = enc ?? "identity";
			let variant = cached.variants.get(variantKey);
			if (!variant) {
				const servedPath = enc ? cached.file + SUFFIX[enc] : cached.file;
				const s = enc ? await stat(servedPath) : null;
				if (enc && (!s || s.mtimeMs < cached.mtimeMs)) {
					variant = cached.variants.get("identity");
				} else {
					const rawBuf = await readFile(servedPath);
					const st = cached.immutable ? (s ?? (await stat(servedPath))) : null;
					const tag = st
						? `${st.size.toString(36)}-${Math.trunc(st.mtimeMs).toString(36)}`
						: createHash("sha1")
								.update(rawBuf)
								.digest("base64url")
								.slice(0, 22);
					variant = {
						etag: `"${tag}${enc ? `-${enc}` : ""}"`,
						body: toUint8(rawBuf),
					};
					if (
						staticCacheBytes + variant.body.byteLength <=
						STATIC_CACHE_MAX_BYTES
					) {
						cached.variants.set(variantKey, variant);
						staticCacheBytes += variant.body.byteLength;
					}
				}
			}
			if (variant) {
				const actualEnc =
					cached.variants.get(variantKey) === variant ? enc : null;
				const headers: Record<string, string> = {
					"Content-Type": cached.mime,
					"Cache-Control": cached.immutable ? IMMUTABLE : "no-cache",
					ETag: variant.etag,
				};
				if (cached.hasVariants) headers.Vary = "Accept-Encoding";
				if (actualEnc) headers["Content-Encoding"] = actualEnc;
				if (etagMatches(req.ifNoneMatch, variant.etag))
					return { status: 304, headers, body: null };
				headers["Content-Length"] = String(variant.body.byteLength);
				return { status: 200, headers, body: variant.body };
			}
		} else {
			cacheDelete(cacheKey, cached);
		}
	}

	if (!(await stat(file))) {
		const old = isBuildAsset(rel) ? await fromPrevious(previous, rel) : null;
		if (old) [base, file] = old;
		else if (await stat(join(file, "index.html")))
			file = join(file, "index.html");
		else if (!extname(file)) file = join(base, "index.html");
		else return text(404, "not found");
	}
	const src = await stat(file);
	if (!src) return text(404, "not found");

	// Precompressed siblings no older than the source.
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
	const chosen = enc ? variants.get(enc)! : src;
	const servedPath = enc ? file + SUFFIX[enc] : file;
	const immutable = file.startsWith(join(base, "_app") + sep);
	// Hashed build assets never change under one name: size and mtime do.
	// The rest (index.html, sw.js) keeps its name across builds, often at the
	// same size, and package installs may flatten mtimes: hash the bytes.
	const buf = await readFile(servedPath);
	const tag = immutable
		? `${chosen.size.toString(36)}-${Math.trunc(chosen.mtimeMs).toString(36)}`
		: createHash("sha1").update(buf).digest("base64url").slice(0, 22);
	const etag = `"${tag}${enc ? `-${enc}` : ""}"`;
	const body = toUint8(buf);
	const mime = MIME[extname(file).toLowerCase()] ?? "application/octet-stream";

	cacheSet(cacheKey, {
		file,
		mime,
		immutable,
		mtimeMs: src.mtimeMs,
		ctimeMs: src.ctimeMs,
		size: src.size,
		ino: src.ino,
		available,
		hasVariants: variants.size > 0,
		variants: new Map([[enc ?? "identity", { etag, body }]]),
	});

	const headers: Record<string, string> = {
		"Content-Type": mime,
		"Cache-Control": immutable ? IMMUTABLE : "no-cache",
		ETag: etag,
	};
	if (variants.size) headers.Vary = "Accept-Encoding";
	if (enc) headers["Content-Encoding"] = enc;

	if (etagMatches(req.ifNoneMatch, etag))
		return { status: 304, headers, body: null };

	headers["Content-Length"] = String(body.byteLength);
	return { status: 200, headers, body };
}
