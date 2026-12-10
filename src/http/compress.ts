import { promisify } from "node:util";
import {
	brotliCompress,
	brotliCompressSync,
	constants,
	gzip,
	gzipSync,
} from "node:zlib";
import type { Context, Next } from "hono";

const br = promisify(brotliCompress);
const gz = promisify(gzip);

/** Smaller than this, a JSON body goes as is (headers would eat the gain). */
export const COMPRESS_MIN = 1024;
/** Small/medium API payloads compress synchronously in microseconds without threadpool hops. */
const SYNC_COMPRESS_MAX = 64 * 1024;

/**
 * Compresses JSON API responses (a transcript page is ~100 KB; tree and
 * agent lists grow with the pool) for clients that accept it: brotli at a
 * fast level, else gzip. Large bodies offload to zlib's thread pool. The
 * event stream and media are left alone: only `application/json` bodies.
 */
export async function compressJson(c: Context, next: Next) {
	await next();
	const res = c.res;
	if (
		!res.body ||
		res.headers.has("content-encoding") ||
		!(res.headers.get("content-type") ?? "").startsWith("application/json")
	)
		return;
	const accept = c.req.header("accept-encoding") ?? "";
	const enc = /\bbr\b/.test(accept)
		? "br"
		: /\bgzip\b/.test(accept)
			? "gzip"
			: null;
	if (!enc) return;
	const raw = Buffer.from(await res.arrayBuffer());
	const headers = new Headers(res.headers);
	headers.append("vary", "Accept-Encoding");
	if (raw.length < COMPRESS_MIN) {
		c.res = new Response(raw, { status: res.status, headers });
		return;
	}
	const brOpts = {
		params: {
			[constants.BROTLI_PARAM_QUALITY]: 1,
			[constants.BROTLI_PARAM_SIZE_HINT]: raw.length,
		},
	};
	const body =
		enc === "br"
			? raw.length <= SYNC_COMPRESS_MAX
				? brotliCompressSync(raw, brOpts)
				: await br(raw, brOpts)
			: raw.length <= SYNC_COMPRESS_MAX
				? gzipSync(raw, { level: 1 })
				: await gz(raw, { level: 2 });
	headers.set("content-encoding", enc);
	headers.delete("content-length");
	c.res = new Response(body, { status: res.status, headers });
}
