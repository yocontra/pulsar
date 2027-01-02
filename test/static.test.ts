import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import {
	mkdirSync,
	mkdtempSync,
	rmSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { brotliCompressSync, gunzipSync, gzipSync } from "node:zlib";
import { IMMUTABLE, negotiate, serveStatic } from "../src/transport/static.ts";

describe("negotiate & serveStatic", () => {
	let root: string;
	const js = "export const x = 1;\n".repeat(200);
	const html = `<!doctype html><title>pulsar</title>${"<p>hi</p>".repeat(200)}`;
	const both = ["br", "gzip"] as const;

	beforeAll(() => {
		root = mkdtempSync(join(tmpdir(), "pulsar-static-"));
		mkdirSync(join(root, "_app"));
		writeFileSync(join(root, "index.html"), html);
		writeFileSync(join(root, "index.html.br"), brotliCompressSync(html));
		writeFileSync(join(root, "index.html.gz"), gzipSync(html));
		writeFileSync(join(root, "_app", "a.1234.js"), js);
		writeFileSync(join(root, "_app", "a.1234.js.br"), brotliCompressSync(js));
		writeFileSync(join(root, "_app", "a.1234.js.gz"), gzipSync(js));
		writeFileSync(join(root, "sw.js"), "self.x = 1;");
		writeFileSync(join(root, "icon.svg"), "<svg/>");
		writeFileSync(join(root, "stale.css"), "body{color:red}");
		writeFileSync(join(root, "stale.css.br"), "not this");
		utimesSync(join(root, "stale.css.br"), new Date(0), new Date(0));
	});
	afterAll(() => rmSync(root, { recursive: true, force: true }));

	const get = (path: string, accept?: string, inm?: string) =>
		serveStatic(root, path, { acceptEncoding: accept, ifNoneMatch: inm });
	const bytes = (b: unknown) => Buffer.from(b as Uint8Array);

	test("negotiate prefers br, q-values, wildcard, x-gzip, identity", () => {
		expect(negotiate("gzip, deflate, br, zstd", both)).toBe("br");
		expect(negotiate("gzip, deflate", both)).toBe("gzip");
		expect(negotiate("br", ["gzip"])).toBeNull();
		expect(negotiate(undefined, both)).toBeNull();
		expect(negotiate("identity", both)).toBeNull();
		expect(negotiate("br;q=0.5, gzip;q=0.8", both)).toBe("gzip");
		expect(negotiate("br;q=0, gzip;q=0", both)).toBeNull();
		expect(negotiate("BR ; Q=1.0", both)).toBe("br");
		expect(negotiate("*;q=0.1, br;q=0", both)).toBe("gzip");
		expect(negotiate("x-gzip", both)).toBe("gzip");
	});

	test("precompressed variants, ETag/304, sw.js hash ETag, cache headers, SPA fallback, traversal", async () => {
		const br = await get("/_app/a.1234.js", "gzip, br");
		expect(br.status).toBe(200);
		expect(br.headers["Content-Encoding"]).toBe("br");
		expect(br.headers.Vary).toBe("Accept-Encoding");
		expect(br.headers["Content-Type"]).toBe("text/javascript; charset=utf-8");
		expect(Number(br.headers["Content-Length"])).toBe(
			bytes(br.body).byteLength,
		);
		const gz = await get("/_app/a.1234.js", "gzip");
		expect(gunzipSync(bytes(gz.body)).toString()).toBe(js);
		const plain = await get("/_app/a.1234.js");
		expect(plain.headers["Content-Encoding"]).toBeUndefined();
		expect(bytes(plain.body).toString()).toBe(js);
		expect(new Set([br, gz, plain].map((r) => r.headers.ETag)).size).toBe(3);

		const etag = br.headers.ETag!;
		const hit = await get("/_app/a.1234.js", "br", etag);
		expect(hit.status).toBe(304);
		expect(hit.body).toBeNull();
		expect((await get("/_app/a.1234.js", "br", `"x", W/${etag}`)).status).toBe(
			304,
		);
		expect((await get("/_app/a.1234.js", "gzip", etag)).status).toBe(200);

		const t = new Date(1_700_000_000_000);
		writeFileSync(join(root, "sw.js"), 'const B="aaaaaaaaaaaa";');
		utimesSync(join(root, "sw.js"), t, t);
		const e1 = (await get("/sw.js")).headers.ETag!;
		writeFileSync(join(root, "sw.js"), 'const B="bbbbbbbbbbbb";');
		utimesSync(join(root, "sw.js"), t, t);
		expect((await get("/sw.js")).headers.ETag).not.toBe(e1);
		expect((await get("/sw.js", undefined, e1)).status).toBe(200);
		writeFileSync(join(root, "sw.js"), "self.x = 1;");

		expect((await get("/_app/a.1234.js")).headers["Cache-Control"]).toBe(
			IMMUTABLE,
		);
		for (const p of [
			"/",
			"/index.html",
			"/sw.js",
			"/icon.svg",
			"/agents/x",
			"/_app/route",
		])
			expect((await get(p)).headers["Cache-Control"]).toBe("no-cache");
		const spa = await get("/agents/abc", "br");
		expect(spa.headers["Content-Type"]).toBe("text/html; charset=utf-8");
		expect(spa.headers["Content-Encoding"]).toBe("br");

		expect((await get("/sw.js", "br, gzip")).headers.Vary).toBeUndefined();
		const stale = await get("/stale.css", "br");
		expect(stale.headers["Content-Encoding"]).toBeUndefined();
		expect(bytes(stale.body).toString()).toBe("body{color:red}");

		for (const p of [
			"/_app/gone.js",
			"/../etc/passwd",
			"/%2e%2e/%2e%2e/etc/passwd",
		])
			expect((await get(p)).status).toBe(404);
		for (const p of ["/%E0%A4%A", "/a%00.js"])
			expect((await get(p)).status).toBe(400);
	});

	test("a variant that does not fit the cache budget keeps its Content-Encoding", async () => {
		const MB = 1024 * 1024;
		const big = brotliCompressSync(randomBytes(Math.round(1.5 * MB)));
		writeFileSync(join(root, "_app", "big.js"), Buffer.alloc(MB, "a"));
		writeFileSync(join(root, "_app", "big.js.br"), big);
		expect((await get("/_app/big.js")).headers["Content-Encoding"]).toBe(
			undefined,
		);
		// Fill the 32 MB budget so that the br variant of big.js cannot be kept.
		for (const name of ["fill1.js", "fill2.js"]) {
			writeFileSync(join(root, "_app", name), Buffer.alloc(15.4 * MB));
			expect((await get(`/_app/${name}`)).status).toBe(200);
		}
		for (let i = 0; i < 2; i++) {
			const br = await get("/_app/big.js", "br");
			expect(br.headers["Content-Encoding"]).toBe("br");
			expect(br.headers.ETag).toEndWith('-br"');
			expect(bytes(br.body).equals(big)).toBe(true);
		}
		const plain = await get("/_app/big.js");
		expect(plain.headers["Content-Encoding"]).toBeUndefined();
		expect(bytes(plain.body).byteLength).toBe(MB);
	}, 30_000);
});

test("a range request on an empty file is not satisfiable", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pulsar-static-empty-"));
	try {
		writeFileSync(join(dir, "empty.txt"), "");
		writeFileSync(join(dir, "five.txt"), "12345");
		for (const range of ["bytes=-5", "bytes=0-"]) {
			const res = await serveStatic(dir, "/empty.txt", { range });
			expect([res.status, res.headers["Content-Range"]]).toEqual([
				416,
				"bytes */0",
			]);
		}
		for (const range of [
			"bytes=-9",
			"bytes=-9007199254740999",
			"bytes=0-9007199254740999",
		]) {
			const tail = await serveStatic(dir, "/five.txt", { range });
			expect([tail.status, tail.headers["Content-Range"]]).toEqual([
				206,
				"bytes 0-4/5",
			]);
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
