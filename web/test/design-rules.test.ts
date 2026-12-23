import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";

// Design rules that a machine can check (web/DESIGN.md, "Shared parts").
// Each rule has an allow-list of files that broke it when the rule was added.
// The lists must only shrink, to empty: fix a file, then delete its line.
// Never add a file. A listed file that is clean again does not fail the test.

const SRC = join(import.meta.dir, "../src");

function walk(dir: string, out: string[] = []): string[] {
	for (const e of readdirSync(dir, { withFileTypes: true })) {
		const p = join(dir, e.name);
		if (e.isDirectory()) walk(p, out);
		else if (/\.(ts|tsx|css)$/.test(e.name)) out.push(p);
	}
	return out;
}

const files = walk(SRC).map((path) => ({
	rel: relative(SRC, path).replaceAll("\\", "/"),
	// Comments may name the forbidden things.
	text: readFileSync(path, "utf8")
		.replace(/\/\*[\s\S]*?\*\//g, "")
		.replace(/^\s*\/\/.*$/gm, ""),
}));

function offenders(
	pattern: RegExp,
	inScope: (rel: string) => boolean = () => true,
): string[] {
	return files
		.filter((f) => inScope(f.rel) && pattern.test(f.text))
		.map((f) => f.rel)
		.sort();
}

// Phone surfaces: the phone shell (with its CSS, for @apply) and *Phone*.tsx.
const isPhoneFile = (rel: string) =>
	rel.startsWith("mobile/") || /(^|\/)[A-Za-z]*Phone[A-Za-z]*\.tsx$/.test(rel);
const isCode = (rel: string) => !rel.endsWith(".css");

// Use confirmAction() from src/ds/index.ts.
const NATIVE_DIALOG_ALLOWED: string[] = [];

// Use <Select> from src/ds/index.ts.
const NATIVE_SELECT_ALLOWED: string[] = [];

// Use the rem type tokens (--ds-text-*), so Dynamic Type works.
const PHONE_PX_TEXT_ALLOWED: string[] = [];

describe("design rules", () => {
	test("no window.confirm, window.prompt or alert()", () => {
		const found = offenders(
			/\bwindow\.(confirm|alert|prompt)\(|(?<![.\w])alert\(/,
			isCode,
		);
		expect(found.filter((f) => !NATIVE_DIALOG_ALLOWED.includes(f))).toEqual([]);
	});

	test("native <select> only in the shared Select", () => {
		const found = offenders(
			/<select\b/,
			(rel) => isCode(rel) && rel !== "components/ui/select.tsx",
		);
		expect(found.filter((f) => !NATIVE_SELECT_ALLOWED.includes(f))).toEqual([]);
	});

	test("no px text sizes (text-[Npx]) on phone surfaces", () => {
		const found = offenders(/\btext-\[\d+(\.\d+)?px\]/, isPhoneFile);
		expect(found.filter((f) => !PHONE_PX_TEXT_ALLOWED.includes(f))).toEqual([]);
	});
});
