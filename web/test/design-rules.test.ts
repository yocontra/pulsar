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

// Phone surfaces: the phone shell and kit (with their CSS, for @apply) and
// *Phone*.tsx.
const isPhoneFile = (rel: string) =>
	rel.startsWith("mobile/") ||
	rel.startsWith("mobile-ui/") ||
	rel === "components/composer/ComposerPlus.tsx" ||
	/(^|\/)[A-Za-z]*Phone[A-Za-z]*\.tsx$/.test(rel);
const isCode = (rel: string) => !rel.endsWith(".css");

// Use confirmAction() from src/ds/index.ts.
const NATIVE_DIALOG_ALLOWED: string[] = [];

// Use <Select> from src/ds/index.ts.
const NATIVE_SELECT_ALLOWED: string[] = [];

// Use the rem type tokens (--ds-text-*), so Dynamic Type works.
const PHONE_PX_TEXT_ALLOWED: string[] = [];

// Amber means "needs you" only (DESIGN.md, "Colors"). This is how many times
// each file may name an amber token, an alias of one or an amber class. A new
// use fails the test: for a caution, a warning or a selection use
// --ds-caution*, --ds-danger* or --ds-primary*. Only when the new use is a
// real "needs you" state (an approval, a question, a needs-you count) raise
// the number of that file. Lower it when a use goes away.
const AMBER =
	/--ds-needs|--ds-accent|--ds-on-needs|--d-needs|--d-accent|--p-needs|--m-orange|var\(--needs|--needs-bg|var\(--brand\)|ds-tone-needs|ion-color-warning|color="warning"|\b(?:text|bg|border|ring|fill|stroke)-(?:needs|brand)\b/g;
const AMBER_BUDGET: Record<string, number> = {
	"approval/HitlCard.tsx": 2,
	"approval/interactions/QuestionForm.tsx": 2,
	"approval/interactions/interactions.css": 4,
	"desktop/NeedsRow.tsx": 1,
	"features/launch/Draft.tsx": 1,
	"features/launch/launch.css": 2,
	"mobile/theme.css": 19,
	"mobile/TabBar.tsx": 2,
	"mobile-ui/ui.css": 2,
	"styles/app.css": 6,
	"styles/conversation.css": 9,
	"styles/desktop.css": 11,
	"styles/ds.css": 10,
	"styles/ionic-theme.css": 12,
	"styles/ios.css": 10,
	"styles/subagents.css": 1,
	"styles/tokens.css": 27,
	"styles/tw-config.css": 4,
};

describe("design rules", () => {
	test("amber tokens only where a needs-you state is drawn", () => {
		const over = files
			.map((f) => ({
				file: f.rel,
				found: f.text.match(AMBER)?.length ?? 0,
				allowed: AMBER_BUDGET[f.rel] ?? 0,
			}))
			.filter((f) => f.found > f.allowed);
		expect(over).toEqual([]);
	});

	test("one button system and one switch: no retired classes", () => {
		// Buttons are `ds-btn` (phone forms: `m-btn`); switches are `Switch`.
		const found = offenders(
			/(?<![\w-])(?:d-btn|q-btn|hosted-button|d-switch|ld-switch)(?![\w-])/,
		);
		expect(found).toEqual([]);
		// The old form button: a `btn` class in markup or a `.btn` rule.
		expect(offenders(/["'`]btn[ "'`]|(?<![\w-])\.btn(?![\w-(.])/)).toEqual([]);
	});

	test('role="switch" only in the shared Switch', () => {
		const found = offenders(
			/role="switch"/,
			(rel) => isCode(rel) && rel !== "ds/ui/switch.tsx",
		);
		expect(found).toEqual([]);
	});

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
			(rel) => isCode(rel) && rel !== "ds/ui/select.tsx",
		);
		expect(found.filter((f) => !NATIVE_SELECT_ALLOWED.includes(f))).toEqual([]);
	});

	test("no px text sizes (text-[Npx]) on phone surfaces", () => {
		const found = offenders(/\btext-\[\d+(\.\d+)?px\]/, isPhoneFile);
		expect(found.filter((f) => !PHONE_PX_TEXT_ALLOWED.includes(f))).toEqual([]);
	});
});
