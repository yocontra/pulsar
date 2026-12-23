import { existsSync, readFileSync, statSync } from "node:fs";
import { join, relative as nativeRelative } from "node:path";

const relative = (from: string, to: string) =>
	nativeRelative(from, to).replaceAll("\\", "/");

import { gzipSync } from "node:zlib";
import {
	closure,
	DIST,
	entryScripts,
	isSidecar,
	layoutChunks,
	walk,
} from "./dist-graph.ts";

const BUDGETS: Record<string, number> = {
	PhoneApp: 188 * 1024,
	DesktopApp: 134 * 1024,
};
const PACKAGE_BYTES = 9.5 * 1024 * 1024;
const PACKAGE_FILES = 445;
const SIDECAR_BYTES = 4.35 * 1024 * 1024;
const problems: string[] = [];

const all = walk(DIST);
const files = all.filter((f) => !isSidecar(f));
const sidecars = all.filter(isSidecar);
const gz = (p: string) =>
	existsSync(`${p}.gz`)
		? statSync(`${p}.gz`).size
		: gzipSync(readFileSync(p)).length;

for (const file of files.filter((f) => f.endsWith(".html"))) {
	const html = readFileSync(file, "utf8");
	const rel = relative(DIST, file);
	for (const m of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)) {
		if (!/\bsrc=/.test(m[1] ?? ""))
			problems.push(`${rel}: inline <script>${(m[2] ?? "").slice(0, 60)}`);
	}
	if (/<style\b/i.test(html)) problems.push(`${rel}: inline <style>`);
	if (/\sstyle=/i.test(html)) problems.push(`${rel}: style= attribute`);
	if (/\son[a-z]+=/i.test(html)) problems.push(`${rel}: inline event handler`);
	if (/javascript:/i.test(html)) problems.push(`${rel}: javascript: URL`);
}

const entry = closure([
	...entryScripts(),
	join(DIST, "boot.js"),
	join(DIST, "prefs.js"),
	join(DIST, "preload.js"),
]);
const layouts = layoutChunks(files);
const initial = new Set<string>(entry);
const js = files.filter((f) => f.endsWith(".js") && f.includes("_app"));
const results: string[] = [];
for (const name of Object.keys(BUDGETS)) {
	const chunk = layouts.find((l) =>
		relative(DIST, l).startsWith(`_app/${name}.`),
	);
	if (!chunk) {
		problems.push(`no ${name} chunk: the per-layout budget can't be checked`);
		continue;
	}
	const c = new Set([...entry, ...closure([chunk])]);
	if (name === "PhoneApp") {
		const reg = (mode: string) =>
			js.find((f) => relative(DIST, f).startsWith(`_app/${mode}-eager.`));
		const ios = reg("ios");
		const md = reg("md");
		if (!ios || !md)
			problems.push(
				"no ios-eager/md-eager chunk (astro.config.mjs ionicModeStyles)",
			);
		else {
			c.add(ios);
			results.push(
				`  (Ionic styles: iOS ${(gz(ios) / 1024).toFixed(1)} KB counted; Android ${(gz(md) / 1024).toFixed(1)} KB in its place)`,
			);
		}
	}
	for (const f of c) initial.add(f);
	const bytes = [...c].reduce((s, f) => s + gz(f), 0);
	const budget = BUDGETS[name]!;
	results.push(
		`initial JS, ${name}: ${(bytes / 1024).toFixed(1)} KB gzipped (budget ${budget / 1024} KB)`,
	);
	if (bytes > budget)
		problems.push(
			`${name} initial JS ${(bytes / 1024).toFixed(1)} KB > ${budget / 1024} KB`,
		);
}
console.log("dist/web chunks (gzipped, * = initial on some layout):");
for (const f of js.sort())
	console.log(
		`  ${initial.has(f) ? "*" : " "} ${(gz(f) / 1024).toFixed(1).padStart(6)} KB  ${relative(DIST, f)}`,
	);
for (const f of files.filter((f) => f.endsWith(".css")))
	console.log(
		`    ${(gz(f) / 1024).toFixed(1).padStart(6)} KB  ${relative(DIST, f)}`,
	);
for (const r of results) console.log(r);

for (const f of js)
	if (/\w\(\w,\w,!!\(1&\w\.i\)\)/.test(readFileSync(f, "utf8")))
		problems.push(
			`${relative(DIST, f)}: Stencil registerStyle is unpatched (inline <style> under CSP)`,
		);

const total = files.reduce((s, f) => s + statSync(f).size, 0);
console.log(
	`dist/web: ${(total / 1024 / 1024).toFixed(2)} MB in ${files.length} files (budget ${PACKAGE_BYTES / 1024 / 1024} MB, ${PACKAGE_FILES} files)`,
);
if (total > PACKAGE_BYTES)
	problems.push(
		`dist/web is ${(total / 1024 / 1024).toFixed(2)} MB > ${PACKAGE_BYTES / 1024 / 1024} MB`,
	);
if (files.length > PACKAGE_FILES)
	problems.push(`dist/web has ${files.length} files > ${PACKAGE_FILES}`);
const sidecarBytes = sidecars.reduce((s, f) => s + statSync(f).size, 0);
console.log(
	`precompressed: ${(sidecarBytes / 1024 / 1024).toFixed(2)} MB in ${sidecars.length} .br/.gz files (budget ${SIDECAR_BYTES / 1024 / 1024} MB)`,
);
// A fast test build compresses less; CI checks the budget in the static job.
if (sidecarBytes > SIDECAR_BYTES && process.env.PULSAR_WEB_BUILD_FAST !== "1")
	problems.push(
		`precompressed sidecars are ${(sidecarBytes / 1024 / 1024).toFixed(2)} MB > ${SIDECAR_BYTES / 1024 / 1024} MB`,
	);
if (!existsSync(join(DIST, "index.html.br")))
	problems.push("index.html is not precompressed (finish-dist.ts)");

const build = /<meta name="pulsar-build" content="([0-9a-f]+)">/.exec(
	readFileSync(join(DIST, "index.html"), "utf8"),
)?.[1];
const sw = readFileSync(join(DIST, "sw.js"), "utf8");
if (!build || !sw.includes(`const BUILD="${build}"`))
	problems.push("sw.js and index.html do not carry the same build id");
if (sw.includes("__PULSAR_"))
	problems.push("sw.js still has a build placeholder");

for (const f of files)
	if (/\.(woff|ttf)$/.test(f))
		problems.push(`${relative(DIST, f)}: only woff2 fonts ship`);

const initialSrc = [...initial]
	.map((f) =>
		readFileSync(f, "utf8").replace(/["_']_app\/[\w.-]+\.(?:js|css)["']/g, ""),
	)
	.join("\n");
for (const [name, marker] of [
	["streamdown", "streamdown"],
	["shiki", "shiki"],
	["mermaid", "mermaid"],
	["katex", "katex"],
	["simplewebauthn", "WebAuthn"],
	["uqr", "QrCode"],
	["TerminalDrawer", "d-term-lines"],
] as const) {
	if (
		[...initial].some((f) => relative(DIST, f).startsWith(`_app/${name}.`)) ||
		initialSrc.includes(marker)
	)
		problems.push(`${name} is in the initial route`);
}

if (problems.length) {
	console.error(`\ncheck-dist failed:\n- ${problems.join("\n- ")}`);
	process.exit(1);
}
console.log("check-dist: ok (no inline scripts or styles; budget met)");
