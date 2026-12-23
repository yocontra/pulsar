import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";

// The first download is the page entry, each feature's register file and one
// layout, with all they import statically. `check-dist` holds its size after a
// build; this test names the usual causes of growth before one.

const SRC = resolve(import.meta.dir, "../src");
const STATIC =
	/(?:^|\n)\s*(?:import|export)\s+(?!type\b)(?:[^"'()]*?\sfrom\s+)?["']([^"']+)["']/g;

function file(from: string, spec: string): string | null {
	if (!spec.startsWith(".")) return null;
	const p = resolve(dirname(from), spec);
	for (const c of [p, `${p}.ts`, `${p}.tsx`])
		if (existsSync(c) && statSync(c).isFile()) return c;
	return null;
}

function closure(entries: string[]): Map<string, string> {
	const seen = new Map<string, string>();
	const stack = entries.map((e) => join(SRC, e));
	while (stack.length) {
		const f = stack.pop() as string;
		if (seen.has(f) || !/\.tsx?$/.test(f)) continue;
		const src = readFileSync(f, "utf8");
		seen.set(f, src);
		for (const m of src.matchAll(STATIC)) {
			const next = file(f, m[1] ?? "");
			if (next) stack.push(next);
		}
	}
	return seen;
}

const registers = readdirSync(join(SRC, "features")).flatMap((d) =>
	["register.ts", "register.tsx"]
		.map((n) => `features/${d}/${n}`)
		.filter((p) => existsSync(join(SRC, p))),
);
const first = closure([
	"main.tsx",
	...registers,
	"components/DesktopApp.tsx",
	"mobile/PhoneApp.tsx",
]);
const names = [...first.keys()].map((f) => relative(SRC, f));

describe("first download", () => {
	test("does not import the shared-parts barrel or rare views", () => {
		// The barrel (`ds/index.ts`) makes every shared part a part of the first
		// download. Import the part's own file on this path.
		for (const late of [
			"ds/index.ts",
			"components/ui/states.tsx",
			"components/ui/segmented.tsx",
			"components/ui/page-header.tsx",
			"components/ui/select.tsx",
			"components/ui/confirm-dialog.tsx",
			"lib/keybindings.ts",
		])
			expect(names, late).not.toContain(late);
	});

	test("a register file holds no component code of its feature", () => {
		const entry = closure(["main.tsx", ...registers]);
		const inFeature = [...entry.keys()]
			.map((f) => relative(SRC, f))
			.filter((f) => /^features\/[^/]+\/[A-Z]/.test(f));
		expect(inFeature).toEqual([]);
	});

	test("uses no icon of the lazy icon group", () => {
		const config = readFileSync(
			resolve(import.meta.dir, "../astro.config.mjs"),
			"utf8",
		);
		const group = /name: "lazy-icons",\s*test: \/.*?icons\\\/\((.*?)\)\\\.mjs/s
			.exec(config)?.[1]
			?.split("|");
		expect(group?.length).toBeGreaterThan(5);
		const kebab = (n: string) =>
			n
				.replace(/Icon$/, "")
				.replace(/([a-z0-9])([A-Z])|([A-Za-z])([0-9])/g, "$1$3-$2$4")
				.toLowerCase();
		const used: string[] = [];
		for (const [f, src] of first)
			for (const m of src.matchAll(
				/import\s*\{([^}]*)\}\s*from\s*"lucide-react"/g,
			))
				for (const raw of (m[1] ?? "").split(",")) {
					const icon = kebab(raw.trim().split(/\s+as\s+/)[0] ?? "");
					if (group?.includes(icon)) used.push(`${relative(SRC, f)}: ${icon}`);
				}
		expect(used).toEqual([]);
	});
});
