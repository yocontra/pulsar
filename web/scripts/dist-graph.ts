import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";

export const DIST = resolve(import.meta.dirname, "../../dist/web");

export const isSidecar = (f: string) => /\.(br|gz)$/.test(f);

export function walk(dir: string): string[] {
	return readdirSync(dir).flatMap((f) => {
		const p = join(dir, f);
		return statSync(p).isDirectory() ? walk(p) : [p];
	});
}

export function entryScripts(dist = DIST): string[] {
	const index = readFileSync(join(dist, "index.html"), "utf8");
	return [
		...index.matchAll(/<script[^>]*\btype="module"[^>]*\bsrc="([^"]+\.js)"/g),
		...index.matchAll(/<link[^>]*rel="modulepreload"[^>]*href="([^"]+)"/g),
	].map((m) => join(dist, m[1]!));
}

export function entryStyles(dist = DIST): string[] {
	const index = readFileSync(join(dist, "index.html"), "utf8");
	return [
		...index.matchAll(/<link[^>]*rel="stylesheet"[^>]*href="([^"]+)"/g),
	].map((m) => join(dist, m[1]!));
}

// The "/" is for an import that directly follows a comment: Rolldown writes
// `/* empty css */import{a}from"./x.js"` with nothing between the two.
export function staticImports(src: string): string[] {
	return [
		...src.matchAll(
			/(?:^|[;\s}/])import\s*(?:[\w$*{}\s,]+?\s*from\s*)?["']([^"']+\.js)["']/g,
		),
	].map((m) => m[1]!);
}

export function closure(starts: string[]): Set<string> {
	const seen = new Set<string>();
	const queue = [...starts];
	while (queue.length) {
		const f = queue.pop()!;
		if (seen.has(f)) continue;
		seen.add(f);
		for (const spec of staticImports(readFileSync(f, "utf8")))
			queue.push(resolve(join(f, ".."), spec));
	}
	return seen;
}

export function layoutChunks(files: string[]): string[] {
	return files.filter((f) =>
		/_app[\\/](DesktopApp|PhoneApp)\.[^\\/]+\.js$/.test(f),
	);
}
