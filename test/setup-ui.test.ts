import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LOGO_SECONDS, logoFrame, logoMode } from "../src/setup/logo.ts";
import { byClient, kindSummary, rows } from "../src/setup/ui.ts";
import { loadState, saveDeclined, saveState } from "../src/setup-kit/state.ts";
import { stripAnsi } from "../src/style.ts";

const ESC = String.fromCharCode(27);

describe("setup UI, logo, and declined state", () => {
	const opts = { subtitle: "9.9.9 · new install", color: "none" as const };
	const home = mkdtempSync(join(tmpdir(), "pulsar-declined-"));
	const before = process.env.PULSAR_HOME;
	process.env.PULSAR_HOME = home;
	afterAll(() => {
		if (before === undefined) delete process.env.PULSAR_HOME;
		else process.env.PULSAR_HOME = before;
		rmSync(home, { recursive: true, force: true });
	});

	test("logoFrame rendering, color modes, and logoMode gating", () => {
		const settled = logoFrame(LOGO_SECONDS, opts);
		expect(settled.length).toBe(11);
		expect(settled.some((l) => l.includes("P U L S A R"))).toBe(true);
		expect(settled.some((l) => l.includes("9.9.9 · new install"))).toBe(true);
		expect(settled.join("\n")).toContain("@@@@@");
		expect(logoFrame(99, opts)).toEqual(settled);
		expect(logoFrame(0.4, opts)).toEqual(logoFrame(0.4, opts));
		expect(logoFrame(0.3, opts)).not.toEqual(settled);
		expect(logoFrame(0, opts).join("\n")).not.toContain("P U L S A R");
		const bare = logoFrame(LOGO_SECONDS, { ...opts, bare: true });
		expect(bare.join("\n")).not.toContain("P U L S A R");
		expect(Math.max(...bare.map((l) => l.length))).toBeLessThanOrEqual(29);
		for (const t of [0, 0.5, LOGO_SECONDS])
			for (const l of logoFrame(t, { ...opts, color: "truecolor" }))
				expect(stripAnsi(l).length).toBeLessThanOrEqual(54);

		expect(
			logoFrame(LOGO_SECONDS, { ...opts, color: "truecolor" }).join(""),
		).toMatch(new RegExp(`${ESC}\\[38;2;\\d+;\\d+;\\d+m`));
		const basic = logoFrame(LOGO_SECONDS, { ...opts, color: "basic" }).join("");
		expect(basic).not.toContain(`${ESC}[38;2;`);
		expect(basic).toMatch(new RegExp(`${ESC}\\[3\\dm`));
		expect(settled.join("")).not.toContain("\x1b");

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

	test("kindSummary, byClient, aligned rows, and declined offers", () => {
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
		const groups = byClient([
			{ client: "codex" },
			{ client: "claude" },
			{ client: "codex" },
		]);
		expect([...groups.keys()]).toEqual(["codex", "claude"]);
		expect(groups.get("codex")?.length).toBe(2);
		expect(
			stripAnsi(rows([{ client: "claude", text: "#1" }], 14)[0] ?? "").indexOf(
				"#1",
			),
		).toBe(
			stripAnsi(
				rows([{ client: "antigravity", text: "#2" }], 14)[0] ?? "",
			).indexOf("#2"),
		);

		saveDeclined("passkey");
		expect(loadState()).toBeNull();
		saveState({ version: "1.0.0", installDir: "/x", undo: [] });
		saveDeclined("passkey");
		saveDeclined("passkey");
		expect(loadState()?.declined).toEqual(["passkey"]);
		expect(loadState()?.undo).toEqual([]);
	});
});
