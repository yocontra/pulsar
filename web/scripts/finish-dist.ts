/**
 * Post-build step for dist/web, after `astro build`, before check-dist.ts:
 *
 * 1. Build id: a hash of the worker template and the other built files. Written into
 *    index.html (`<meta name="pulsar-build">`) and sw.js, whose cache is
 *    named after it, so one service worker's cache only ever holds one
 *    build's shell.
 * 2. Precache list in sw.js: the shell ("/", boot.js, manifest, icon) and
 *    every JS and CSS file of the build. A page the service worker serves
 *    from its cache (a slow or failing network, a deploy since) then never
 *    needs the server for a chunk of its own build: lazy screens included.
 *    index.html gets a modulepreload for each static import of the entry, so
 *    the browser fetches them with the entry instead of one round trip later.
 * 3. First-load scripts minified.
 * 4. Precompression: `.br` and `.gz` next to every text file of 1 KB or
 *    more where it saves 10%+; src/transport/static.ts serves them.
 */
import { createHash } from "node:crypto";
import {
	mkdirSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { readFile, rename, writeFile } from "node:fs/promises";
import { availableParallelism } from "node:os";
import { extname, join, relative as nativeRelative } from "node:path";

/** `relative` with `/` on every platform (URLs, hashes and the checks below use it). */
const relative = (from: string, to: string) =>
	nativeRelative(from, to).replaceAll("\\", "/");

import { promisify } from "node:util";
import { brotliCompress, constants, gzip } from "node:zlib";
import {
	closure,
	DIST,
	entryScripts,
	entryStyles,
	isSidecar,
	walk,
} from "./dist-graph.ts";

const COMPRESSIBLE = new Set([
	".html",
	".js",
	".mjs",
	".css",
	".svg",
	".json",
	".webmanifest",
	".txt",
	".map",
]);

// Runs once per `astro build` output (it rewrites index.html and sw.js).
const swPath = join(DIST, "sw.js");
const sw = new Bun.Transpiler({
	loader: "js",
	minifyWhitespace: true,
}).transformSync(readFileSync(swPath, "utf8"));
if (
	!sw.includes('"__PULSAR_BUILD__"') ||
	!sw.includes('["__PULSAR_PRECACHE__"]') ||
	!sw.includes('["__PULSAR_APP_FILES__"]')
)
	throw new Error("sw.js is missing the build placeholders");

// A rebuild over an old dist: drop stale sidecars first.
for (const f of walk(DIST)) if (isSidecar(f)) rmSync(f);

// These classic scripts run before the app module and ship outside its bundler.
for (const name of ["boot.js", "prefs.js", "preload.js"]) {
	const path = join(DIST, name);
	const build = await Bun.build({ entrypoints: [path], minify: true });
	if (!build.success || !build.outputs[0]) throw new Error(`${name}: no build`);
	writeFileSync(path, await build.outputs[0].text());
}

const files = walk(DIST).sort();
const hash = createHash("sha256").update("sw.js\0").update(sw);
for (const f of files) {
	if (relative(DIST, f) === "sw.js") continue;
	hash.update(relative(DIST, f)).update("\0").update(readFileSync(f));
}
const build = hash.digest("hex").slice(0, 12);

const indexPath = join(DIST, "index.html");
const index = readFileSync(indexPath, "utf8");
if (!index.includes("<head>")) throw new Error("index.html has no <head>");
const entries = entryScripts();
const preloads = [...closure(entries)]
	.filter((f) => !entries.includes(f))
	.map((f) => `<link rel="modulepreload" href="/${relative(DIST, f)}">`)
	.join("");
writeFileSync(
	indexPath,
	index
		.replace("<head>", `<head><meta name="pulsar-build" content="${build}">`)
		.replace("</head>", `${preloads}</head>`),
);

// Precache the app shell, entry, both layout closures, and core offline screens
// (`UsageView`, `DiagnosticsView`, etc.) so `sw.js` installs ~40 files (~300 KB br)
// instead of all 400+ Shiki/Mermaid/KaTeX/diagram vendor chunks (which cache lazily on fetch).
const coreRoots = files.filter((f) =>
	/_app\/(DesktopApp|PhoneApp|UsagePages|UsagePhone|UsageView|DiagnosticsPages|Screens|data|ios-eager|md-eager)\.[^/]+\.js$/.test(
		relative(DIST, f),
	),
);
const coreCss = files.filter((f) => {
	const rel = relative(DIST, f);
	return /^_app\/[^/]+\.css$/.test(rel) && !/^_app\/katex\./.test(rel);
});
const coreClosure = closure([...entries, ...coreRoots]);
const appFiles = [...new Set([...coreCss, ...coreClosure])].filter((f) =>
	/^_app\/[^/]+\.(js|css)$/.test(relative(DIST, f)),
);
if (!entries.every((f) => appFiles.includes(f)))
	throw new Error("an entry script is not under _app/");
const shell = [...new Set([...entryStyles(), ...appFiles])];
const precache = [
	"/",
	"/boot.js",
	"/prefs.js",
	"/preload.js",
	"/manifest.webmanifest",
	"/icon.svg",
	"/harness-marks.svg",
];
writeFileSync(
	swPath,
	sw
		.replace('"__PULSAR_BUILD__"', JSON.stringify(build))
		.replace('["__PULSAR_PRECACHE__"]', JSON.stringify(precache))
		.replace(
			'["__PULSAR_APP_FILES__"]',
			JSON.stringify(shell.map((file) => relative(join(DIST, "_app"), file))),
		),
);

const brotliAsync = promisify(brotliCompress);
const gzipAsync = promisify(gzip);
const PRECOMPRESS_CACHE = join(
	import.meta.dir,
	"..",
	"..",
	".cache",
	"precompress",
);
try {
	mkdirSync(PRECOMPRESS_CACHE, { recursive: true });
} catch {}

async function cachedRead(path: string): Promise<Buffer | null> {
	try {
		return await readFile(path);
	} catch {
		return null;
	}
}

async function cachedWrite(path: string, data: Buffer): Promise<void> {
	const tmp = `${path}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
	try {
		await writeFile(tmp, data);
		await rename(tmp, path);
	} catch {}
}

const targets = walk(DIST)
	.filter((f) => COMPRESSIBLE.has(extname(f)))
	.map((f) => ({ f, data: readFileSync(f) }))
	.filter((item) => item.data.length >= 1024)
	.sort((a, b) => b.data.length - a.data.length);

let raw = 0;
let br = 0;
let gz = 0;
const count = targets.length;
let cursor = 0;
const workers = Math.max(2, availableParallelism());

await Promise.all(
	Array.from({ length: Math.min(workers, targets.length) }, async () => {
		for (;;) {
			const idx = cursor++;
			const item = targets[idx];
			if (!item) return;
			const { f, data } = item;
			const key = createHash("sha256").update(data).digest("hex");
			const brCache = join(PRECOMPRESS_CACHE, `v1-${key}.br`);
			const gzCache = join(PRECOMPRESS_CACHE, `v1-${key}.gz`);

			const [hitBr, hitGz] = await Promise.all([
				cachedRead(brCache),
				cachedRead(gzCache),
			]);
			const [b, g] = await Promise.all([
				hitBr ??
					brotliAsync(data, {
						params: {
							[constants.BROTLI_PARAM_QUALITY]: 11,
							[constants.BROTLI_PARAM_SIZE_HINT]: data.length,
						},
					}).then(async (buf) => {
						await cachedWrite(brCache, buf);
						return buf;
					}),
				hitGz ??
					gzipAsync(data, { level: 9 }).then(async (buf) => {
						await cachedWrite(gzCache, buf);
						return buf;
					}),
			]);

			const writes: Promise<void>[] = [];
			if (b.length < data.length * 0.9) {
				writes.push(writeFile(`${f}.br`, b));
				br += b.length;
			}
			if (g.length < data.length * 0.9) {
				writes.push(writeFile(`${f}.gz`, g));
				gz += g.length;
			}
			raw += data.length;
			if (writes.length > 0) await Promise.all(writes);
		}
	}),
);
const kb = (n: number) => `${(n / 1024).toFixed(0)} KB`;
// What a phone's worker stores and downloads (br) per build.
const stored = shell.reduce((s, f) => s + statSync(f).size, 0);
const wire = shell.reduce((s, f) => {
	try {
		return s + statSync(`${f}.br`).size;
	} catch {
		return s + statSync(f).size;
	}
}, 0);
console.log(
	`finish-dist: build ${build}; precache ${precache.length} files (${kb(stored)}, br ${kb(wire)}); compressed ${count} files ${kb(raw)} -> br ${kb(br)}, gzip ${kb(gz)}`,
);
