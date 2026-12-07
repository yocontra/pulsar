import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LOGO_SECONDS, logoFrame, logoMode } from "../src/setup/logo.ts";
import { loadState, saveDeclined, saveState } from "../src/setup/state.ts";
import { byClient, kindSummary, rows } from "../src/setup/ui.ts";
import { stripAnsi } from "../src/style.ts";

const ESC = String.fromCharCode(27);

describe("setup logo", () => {
	const opts = { subtitle: "9.9.9 · new install", color: "none" as const };

	test("the settled frame is the logo with the wordmark and subtitle", () => {
		const lines = logoFrame(LOGO_SECONDS, opts);
		expect(lines.length).toBe(11);
		expect(lines.some((l) => l.includes("P U L S A R"))).toBe(true);
		expect(lines.some((l) => l.includes("9.9.9 · new install"))).toBe(true);
		// The core and rings are there.
		expect(lines.join("\n")).toContain("@@@@@");
		expect(lines.join("\n")).toContain("=========");
		// Any later time is the same settled frame.
		expect(logoFrame(99, opts)).toEqual(lines);
	});

	test("frames are deterministic, start empty, and stay within the width", () => {
		expect(logoFrame(0.4, opts)).toEqual(logoFrame(0.4, opts));
		// The wordmark and outer rings have not appeared yet.
		const first = logoFrame(0, opts).join("\n");
		expect(first).not.toContain("P U L S A R");
		expect(first).not.toContain("=========");
		for (const t of [0, 0.2, 0.5, 0.9, 1.1, LOGO_SECONDS])
			for (const l of logoFrame(t, { ...opts, color: "truecolor" }))
				expect(stripAnsi(l).length).toBeLessThanOrEqual(29 + 3 + 22);
	});

	test("mid-reveal glyphs are still settling; bare drops the wordmark", () => {
		expect(logoFrame(0.3, opts)).not.toEqual(logoFrame(LOGO_SECONDS, opts));
		const bare = logoFrame(LOGO_SECONDS, { ...opts, bare: true });
		expect(bare.join("\n")).not.toContain("P U L S A R");
		expect(Math.max(...bare.map((l) => l.length))).toBeLessThanOrEqual(29);
	});

	test("truecolor frames use 24-bit colour, basic ones named colours, none plain text", () => {
		const t = logoFrame(LOGO_SECONDS, { ...opts, color: "truecolor" }).join("");
		expect(t).toMatch(new RegExp(`${ESC}\\[38;2;\\d+;\\d+;\\d+m`));
		const b = logoFrame(LOGO_SECONDS, { ...opts, color: "basic" }).join("");
		expect(b).not.toContain(`${ESC}[38;2;`);
		expect(b).toMatch(new RegExp(`${ESC}\\[3\\dm`));
		expect(logoFrame(LOGO_SECONDS, opts).join("")).not.toContain("\x1b");
	});

	test("shown only on a wide enough terminal, animated only in truecolor outside CI", () => {
		const tty = { isTTY: true, columns: 100 } as NodeJS.WriteStream;
		expect(logoMode({ isTTY: false } as NodeJS.WriteStream, {})).toBeNull();
		expect(
			logoMode({ isTTY: true, columns: 20 } as NodeJS.WriteStream, {}),
		).toBeNull();
		expect(logoMode(tty, { NO_COLOR: "1" })).toEqual({
			color: "none",
			animate: false,
		});
		expect(logoMode(tty, { FORCE_COLOR: "1" })?.color).toBe("basic");
		expect(
			logoMode(tty, { FORCE_COLOR: "1", COLORTERM: "truecolor", CI: "1" })
				?.animate,
		).toBe(false);
		expect(
			logoMode(tty, {
				FORCE_COLOR: "1",
				COLORTERM: "truecolor",
				PULSAR_NO_ANIMATION: "1",
			})?.animate,
		).toBe(false);
	});
});

describe("setup plan rows", () => {
	test("kindSummary counts by kind; the MCP server and command are not counted", () => {
		expect(
			kindSummary([
				{ kind: "hook" },
				{ kind: "mcp" },
				{ kind: "skill" },
				{ kind: "hook" },
				{ kind: "skill" },
				{ kind: "setting" },
			]),
		).toBe("MCP server · 2 hooks · 2 skills · 1 setting");
		expect(kindSummary([{ kind: "command" }])).toBe("`pulsar` command");
		expect(kindSummary([])).toBe("");
	});

	test("byClient keeps first-seen order", () => {
		const groups = byClient([
			{ client: "codex" },
			{ client: "claude" },
			{ client: "codex" },
		]);
		expect([...groups.keys()]).toEqual(["codex", "claude"]);
		expect(groups.get("codex")?.length).toBe(2);
	});

	test("rows printed one at a time line up with a shared width", () => {
		const a = stripAnsi(rows([{ client: "claude", text: "#1" }], 14)[0] ?? "");
		const b = stripAnsi(
			rows([{ client: "antigravity", text: "#2" }], 14)[0] ?? "",
		);
		expect(a.indexOf("#1")).toBe(b.indexOf("#2"));
	});
});

describe("declined offers", () => {
	const home = mkdtempSync(join(tmpdir(), "pulsar-declined-"));
	const before = process.env.PULSAR_HOME;
	process.env.PULSAR_HOME = home;
	afterAll(() => {
		if (before === undefined) delete process.env.PULSAR_HOME;
		else process.env.PULSAR_HOME = before;
		rmSync(home, { recursive: true, force: true });
	});

	test("are saved once and kept by an old state file", () => {
		// Without setup state there is nowhere to remember it.
		saveDeclined("passkey");
		expect(loadState()).toBeNull();
		// A state file from before `declined` existed.
		saveState({ version: "1.0.0", installDir: "/x", undo: [] });
		saveDeclined("passkey");
		saveDeclined("passkey");
		expect(loadState()?.declined).toEqual(["passkey"]);
		expect(loadState()?.undo).toEqual([]);
	});
});
