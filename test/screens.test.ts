import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
	readClaude,
	readCodex,
	readOpencode,
} from "../src/harnesses/screens.ts";

const pane = (name: string) =>
	readFileSync(join(import.meta.dir, "fixtures", "panes", name), "utf8");

describe("terminal screen parsers", () => {
	test("Claude Code 2.1.330 screens, footers, and non-prompts", () => {
		for (const [file, mode] of [
			["claude-2.1.330-default.ansi", "default"],
			["claude-2.1.330-acceptEdits.ansi", "acceptEdits"],
			["claude-2.1.330-plan.ansi", "plan"],
			["claude-2.1.330-auto.ansi", "auto"],
			["claude-2.1.330-auto-startup.ansi", "auto"],
			["claude-2.1.330-named.ansi", "auto"],
		] as const)
			expect(readClaude(pane(file)), file).toEqual({
				recognized: true,
				mode,
				input: "empty",
			});

		expect(readClaude(pane("claude-2.1.330-draft.ansi"))).toMatchObject({
			recognized: true,
			mode: "plan",
			input: "draft",
		});
		expect(readClaude(pane("claude-2.1.330-slash-menu.ansi"))).toMatchObject({
			recognized: true,
			input: "draft",
		});
		expect(readClaude(pane("claude-2.1.330-trust-dialog.txt")).recognized).toBe(
			false,
		);
		expect(readClaude("").recognized).toBe(false);
		expect(readClaude("$ ls\nfoo\n").recognized).toBe(false);

		const box = (f: string) =>
			`${"─".repeat(40)}\n❯ \n${"─".repeat(40)}\n  ${f}\n`;
		expect(
			readClaude(box("⏵⏵ bypass permissions on (shift+tab to cycle)")).mode,
		).toBe("bypassPermissions");
		expect(readClaude(box("⏵⏵ don't ask on")).mode).toBe("dontAsk");
		expect(readClaude(box("? for shortcuts")).mode).toBeNull();
		expect(readClaude(box("something new")).mode).toBeNull();
	});

	test("Codex 0.171.0 and OpenCode 2.2.5 screens", () => {
		expect(readCodex(pane("codex-0.171.0-default.ansi"))).toEqual({
			recognized: true,
			mode: null,
			input: "empty",
		});
		expect(readCodex(pane("codex-0.171.0-plan.ansi"))).toEqual({
			recognized: true,
			mode: "plan",
			input: "empty",
		});
		expect(readCodex(pane("codex-0.171.0-draft.ansi")).input).toBe("draft");
		expect(
			readCodex(
				"Trust this folder?\n› 1. Trust and continue\n  2. Back\n  enter continue · esc back\n",
			).recognized,
		).toBe(false);

		expect(
			readOpencode(
				pane("opencode-2.2.5-build.ansi").replace("Build", "Build auto"),
			),
		).toEqual({
			recognized: true,
			mode: "build",
			nativeYolo: true,
			input: "empty",
		});
		expect(readOpencode(pane("opencode-2.2.5-build.ansi"))).toEqual({
			recognized: true,
			mode: "build",
			input: "empty",
		});
		expect(readOpencode(pane("opencode-2.2.5-plan.ansi"))).toEqual({
			recognized: true,
			mode: "plan",
			input: "empty",
		});
		expect(
			readOpencode(
				pane("opencode-2.2.5-build.ansi").replace(
					"\x1b[38;2;128;128;128mAsk anything…",
					"\x1b[38;2;238;238;238mfix the tests",
				),
			).input,
		).toBe("draft");
	});
});
