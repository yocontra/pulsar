import "./window-shim.ts";
import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { ChangedFile } from "../src/api/types.ts";

const g = globalThis as { innerWidth?: number };
g.innerWidth ??= 1100;

const { StatusMark, Counts } = await import("../src/changes/FileList.tsx");
const { CONVERSATION_MIN, PANEL_DEFAULT, PANEL_MIN, panelFit, stepKey } =
	await import("../src/changes/panel-state.ts");
const { maySecret } = await import("../src/features/files/FilesPage.tsx");
const { noPrText } = await import("../src/features/prreview/Review.tsx");

const file = (over: Partial<ChangedFile>): ChangedFile => ({
	path: "src/a.ts",
	status: "modified",
	staged: false,
	unstaged: true,
	binary: false,
	added: 18233,
	removed: 17912,
	key: "k",
	...over,
});

describe("changes panel fit (DF-01)", () => {
	test("the conversation keeps its minimum width beside the panel", () => {
		for (const host of [760, 800, 900, 1200, 2000]) {
			const fit = panelFit(host, PANEL_DEFAULT, 1200);
			expect(fit.overlay).toBe(false);
			expect(host - fit.width).toBeGreaterThanOrEqual(CONVERSATION_MIN);
			expect(fit.width).toBeGreaterThanOrEqual(PANEL_MIN);
			expect(fit.width).toBeLessThanOrEqual(fit.max);
		}
	});

	test("a split too narrow for both shows the panel as a drawer", () => {
		for (const host of [320, 500, 739]) {
			const fit = panelFit(host, PANEL_DEFAULT, 1200);
			expect(fit.overlay).toBe(true);
			expect(fit.width).toBeLessThanOrEqual(host);
		}
	});

	test("an unmeasured split keeps the saved width", () => {
		expect(panelFit(0, 480, 1200)).toMatchObject({
			overlay: false,
			width: 480,
		});
	});
});

describe("changes file rows", () => {
	test("counts use thousands separators (DF-40)", () => {
		const html = renderToStaticMarkup(<Counts file={file({})} />);
		expect(html).toContain(`+${(18233).toLocaleString()}`);
		expect(html).toContain(`−${(17912).toLocaleString()}`);
	});

	test("the status can show its word, not only a letter", () => {
		const html = renderToStaticMarkup(
			<StatusMark file={file({ status: "renamed" })} word />,
		);
		expect(html).toContain("cv-status-word");
		expect(html).toContain("Renamed");
	});
});

describe("files and PR review copy", () => {
	test("secret-like file names get a mark (PF-28)", () => {
		for (const name of [".env", ".env.local", "server.pem", "id_ed25519"])
			expect(maySecret(name)).toBe(true);
		for (const name of ["README.md", "environment.ts", "keys.test.ts"])
			expect(maySecret(name)).toBe(false);
	});

	test("the no-PR text is never a loading or error sentence (DF-41)", () => {
		const base = { pr: null, files: [], threads: [] } as never;
		expect(noPrText(base)).toBe("No PR for this branch.");
		expect(
			noPrText({ ...(base as object), reason: "no_github" } as never),
		).toBe("This branch has no GitHub remote.");
	});
});

test("bracket keys move between files, but not with Cmd or Ctrl", () => {
	const step = (key: string, mods: Partial<KeyboardEvent> = {}) =>
		stepKey({
			key,
			metaKey: false,
			ctrlKey: false,
			altKey: false,
			...mods,
		} as KeyboardEvent);
	expect([step("]"), step("["), step("a")]).toEqual([1, -1, 0]);
	expect(step("[", { metaKey: true })).toBe(0);
	expect(step("]", { ctrlKey: true })).toBe(0);
	// Many keyboards type these characters with Option or AltGr.
	expect(step("[", { altKey: true })).toBe(-1);
	expect(step("]", { altKey: true, ctrlKey: true })).toBe(1);
});
