import {
	cpSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { APIRequestContext, Page } from "@playwright/test";
import { expect } from "./fixtures.ts";
import { mockPost } from "./helpers.ts";

export const DIST = resolve(import.meta.dirname, "../../dist/web");

export function current() {
	const html = readFileSync(join(DIST, "index.html"), "utf8");
	return {
		build: /name="pulsar-build" content="([0-9a-f]+)"/.exec(html)![1]!,
		entry: /<script type="module" src="([^"]+)"/.exec(html)![1]!,
	};
}

export async function serve(
	request: APIRequestContext,
	body: {
		root?: string;
		htmlDelayMs?: number;
		webBuild?: string;
		previous?: string[];
	} = {},
) {
	await mockPost(request, "static", body);
}

const staged: string[] = [];
export async function resetBuild({
	page,
	request,
}: {
	page: Page;
	request: APIRequestContext;
}) {
	// A reloaded page can still load chunks of the build that goes away here.
	await page.goto("about:blank");
	await serve(request);
	for (const dir of staged.splice(0))
		rmSync(dir, { recursive: true, force: true });
}

export function stageBuild(opts: { legacySw?: boolean } = {}) {
	const root = mkdtempSync(join(tmpdir(), "pulsar-build-"));
	staged.push(root);
	cpSync(DIST, root, { recursive: true });
	const list = () => readdirSync(root, { recursive: true, encoding: "utf8" });
	for (const f of list()) if (/\.(br|gz)$/.test(f)) rmSync(join(root, f));
	const { build: old, entry } = current();
	const build = `${old.slice(0, 6)}${Math.random().toString(16).slice(2, 8)}`;
	const renamed = new Map<string, string>();
	for (const f of list()) {
		const m = /^_app\/([^/]+)\.(js|css)$/.exec(f);
		if (!m) continue;
		renamed.set(`${m[1]}.${m[2]}`, `${m[1]}.old.${m[2]}`);
		renameSync(join(root, f), join(root, "_app", `${m[1]}.old.${m[2]}`));
	}
	const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	const names = new RegExp(
		`(?<=[/"'\`])(${[...renamed.keys()].map(escapeRe).join("|")})(?=[?"'\`)])`,
		"g",
	);
	for (const f of list()) {
		if (!/\.(js|css|html)$/.test(f)) continue;
		const src = readFileSync(join(root, f), "utf8");
		const out = src
			.replace(names, (n) => renamed.get(n)!)
			.replaceAll(old, build);
		if (out !== src) writeFileSync(join(root, f), out);
	}
	if (opts.legacySw)
		cpSync(
			resolve(import.meta.dirname, "fixtures/sw-v2.js"),
			join(root, "sw.js"),
		);
	const oldEntry = entry.replace(/\.js$/, ".old.js");
	const html = readFileSync(join(root, "index.html"), "utf8");
	expect(html).toContain(oldEntry);
	expect(html).toContain(build);
	return { root, build, entry: oldEntry };
}
