import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import type { AgentRow, Approval } from "../src/api/types.ts";
import { editTexts } from "../src/data/items.ts";
import { harnessKey, harnessName } from "../src/ds/ui/agent-avatar.tsx";
import { harnessUi } from "../src/harnesses/index.ts";
import {
	activityLine,
	ago,
	badgeCount,
	duration,
	needYou,
	noun,
	plural,
	STATUS_LABEL,
	shortModel,
} from "../src/lib/format.ts";
import { createHighlighter } from "../src/lib/shiki.ts";
import { wakeSummary } from "../src/lib/wake.ts";
import { agentButtons } from "../src/mobile/actions.ts";
import { diffRows } from "../src/render/Diff.tsx";
import { langForPath, langLabel } from "../src/render/highlight.tsx";
import { peerFrom, userAuthor } from "../src/session/messages.ts";
import { toolKind, toolLabel } from "../src/session/ToolCard.tsx";
import { seriesColor } from "../src/usage/UsageChart.tsx";

test("shortModel leaves out the date of a dated model id", () => {
	expect(
		[
			"claude-haiku-4-5-20251001",
			"claude-opus-4-20250514",
			"claude-opus-5-6",
			"gpt-6.2-sol",
		].map(shortModel),
	).toEqual(["haiku-4.5", "opus-4", "opus-5.6", "gpt-6.2-sol"]);
});

describe("design system helpers & tokens", () => {
	test("activity, counts, durations, wakeSummary, harnesses & conversation helpers", () => {
		const row = {
				activity: null,
				branch: null,
				machine: "studio",
				needsYou: null,
				project: null,
				state: "unknown",
			} as const,
			now = new Date(2026, 10, 17, 15, 0, 0).getTime(),
			t = editTexts("Edit", {
				old_string: "a\nb\nc",
				new_string: "a\nB\nc\nd",
			})!,
			d = diffRows(t.before, t.after);
		expect([
			activityLine(row),
			activityLine({ ...row, project: "earthmark" }),
			activityLine({ ...row, branch: "main" }),
			activityLine(row, true),
			activityLine({ ...row, activity: "Ran a command", state: "busy" }),
			plural(0, "machine"),
			plural(2841, "agent"),
			plural(3, "match", "matches"),
			noun(1, "step"),
			noun(4, "step"),
			needYou(1),
			needYou(3),
			badgeCount(140),
			Object.values(STATUS_LABEL),
			ago(now - 2_000, now),
			ago(now - 4 * 60_000, now),
			ago(now - 24 * 3_600_000, now),
			duration(3100),
			duration(80 * 60_000),
			wakeSummary({ wakes: 1, held: 0 }),
			wakeSummary({ wakes: 40, "inbox-only": 2 }),
		]).toEqual([
			"Activity unavailable",
			"In earthmark",
			"On main",
			"studio",
			"Ran a command",
			"0 machines",
			"2,841 agents",
			"3 matches",
			"step",
			"steps",
			"1 needs you",
			"3 need you",
			"99+",
			["Needs you", "Status unknown", "Working", "Idle", "Offline"],
			"now",
			"4 min ago",
			"yesterday",
			"3.1 s",
			"1 h 20 min",
			"1 wakes now",
			"40 wake now · 2 inbox only",
		]);

		for (const [k, v] of [
			["claude-code", "claude"],
			["codex", "codex"],
			["agy", "antigravity"],
			["aider", "other"],
			[null, "other"],
		] as const)
			expect(harnessKey(k)).toBe(v);
		expect([
			harnessName("antigravity"),
			harnessName("aider"),
			harnessName(undefined),
			harnessUi("antigravity").title?.({ tool: "ask_question" } as Approval),
			seriesColor("antigravity"),
			agentButtons(
				{
					id: "antigravity:123",
					name: "agy",
					harness: "antigravity",
					machine: "m1",
					project: "p",
					state: "idle",
					tags: [],
					capabilities: {
						surface: "attached",
						inbox: true,
						steer: true,
						wake: true,
						stop: true,
						status: true,
						transcript: true,
						subagents: true,
					},
				} as unknown as AgentRow,
				false,
			).some((b) => b.kind === "mode"),
		]).toEqual([
			"Google Antigravity",
			"aider",
			"Agent",
			"Antigravity asks",
			"var(--ds-h-antigravity-fg, var(--ds-text-3))",
			true,
		]);

		expect([
			userAuthor("you via pulsar (studio)"),
			userAuthor(undefined),
			peerFrom("codex@apparish · m_7a1"),
			toolKind("exec_command"),
			toolKind("mcp__pulsar__send"),
			toolKind("Frobnicate"),
			toolLabel("mcp__pulsar__send"),
			toolLabel("NotebookEdit"),
			d.added,
			d.removed,
			editTexts("Write", { content: "x" }),
			editTexts("Read", { file_path: "a" }),
			langForPath("src/a.ts"),
			langForPath("n.txt"),
			langLabel("ts"),
			langLabel(null),
		]).toEqual([
			{ name: "You", via: "via Pulsar · studio" },
			{ name: "You" },
			"codex@apparish",
			"shell",
			"mcp",
			"other",
			"pulsar.send",
			"Notebook edit",
			2,
			1,
			{ before: "", after: "x", created: true },
			null,
			"typescript",
			null,
			"TypeScript",
			"Text",
		]);
	});

	test("shiki theme and CSS token parity + WCAG AA contrast", async () => {
		const h = await createHighlighter({ langs: ["bash"], themes: ["pulsar"] }),
			colors = new Set(
				h
					.codeToTokens('git diff --stat && BUN_ENV=test bun test "auth"', {
						lang: "bash",
						theme: "pulsar",
						tokenizeTimeLimit: 0,
					})
					.tokens[0]!.map((t) => t.color),
			);
		expect(colors.size).toBeGreaterThan(2);
		for (const c of colors) expect(c).toMatch(/^var\(--ds-/);

		const css = readFileSync(
				new URL("../src/styles/tokens.css", import.meta.url),
				"utf8",
			),
			decls = (start: string) => {
				let depth = 0,
					buf = "";
				for (const ch of css.slice(
					css.indexOf("{", css.indexOf(start) + start.length - 1) + 1,
				)) {
					if (ch === "{") depth++;
					if (ch === "}") {
						if (depth === 0) break;
						depth--;
					}
					buf += ch;
				}
				const m = new Map<string, string>();
				for (const x of buf.matchAll(/(--ds-[\w-]+):\s*([^;]+);/g))
					m.set(x[1]!, x[2]!.replace(/\s+/g, " ").trim());
				return m;
			},
			light = decls(":where(:root) {"),
			media = decls(':where(:root:not([data-theme="light"])) {'),
			forcedDark = decls(':where(:root[data-theme="dark"]) {');
		expect(media.size).toBeGreaterThan(50);
		expect(Object.fromEntries(forcedDark)).toEqual(Object.fromEntries(media));
		for (const k of forcedDark.keys()) expect(light.has(k)).toBe(true);

		type RGB = [number, number, number];
		const color = (v: string, t: Map<string, string>, under: RGB): RGB => {
				const ref = /^var\((--ds-[\w-]+)\)$/.exec(v);
				if (ref) return color(t.get(ref[1]!)!, t, under);
				if (v.startsWith("#"))
					return [1, 3, 5].map((i) =>
						Number.parseInt(v.slice(i, i + 2), 16),
					) as RGB;
				const m =
						/rgba?\(([\d.]+),\s*([\d.]+),\s*([\d.]+)(?:,\s*([\d.]+))?\)/.exec(
							v,
						)!,
					a = Number(m[4] ?? 1);
				return [1, 2, 3].map(
					(i, k) => a * Number(m[i]) + (1 - a) * under[k]!,
				) as RGB;
			},
			lum = (c: RGB) => {
				const [r, g, b] = c.map((x) => {
					const s = x / 255;
					return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
				}) as RGB;
				return 0.2126 * r + 0.7152 * g + 0.0722 * b;
			},
			PAIRS: [string, string][] = [
				["--ds-text", "--ds-bg"],
				["--ds-text-2", "--ds-surface-3"],
				["--ds-text-3", "--ds-bg"],
				["--ds-text-3", "--ds-surface"],
				["--ds-text-3", "--ds-surface-2"],
				["--ds-text-3", "--ds-code-head"],
				["--ds-busy-text", "--ds-busy-soft"],
				["--ds-needs-text", "--ds-needs-soft"],
				["--ds-caution-text", "--ds-caution-soft"],
				["--ds-danger-text", "--ds-danger-soft"],
				["--ds-success-text", "--ds-success-soft"],
				["--ds-peer-text", "--ds-peer-soft"],
				["--ds-accent-text", "--ds-surface"],
				["--ds-link", "--ds-bg"],
				["--ds-on-primary", "--ds-primary"],
				["--ds-on-needs", "--ds-needs-badge"],
				["--ds-code-inline-text", "--ds-surface"],
				["--ds-syn-fg", "--ds-code-bg"],
				["--ds-syn-comment", "--ds-code-bg"],
				["--ds-syn-keyword", "--ds-code-bg"],
				["--ds-syn-string", "--ds-code-bg"],
				["--ds-syn-function", "--ds-code-bg"],
				["--ds-syn-type", "--ds-code-bg"],
				["--ds-syn-number", "--ds-code-bg"],
				["--ds-syn-variable", "--ds-code-bg"],
				["--ds-diff-add-text", "--ds-diff-add-bg"],
				["--ds-diff-del-text", "--ds-diff-del-bg"],
			];
		for (const [name, t] of [
			["light", light],
			["dark", new Map([...light, ...forcedDark])],
		] as const) {
			const page = color(t.get("--ds-bg")!, t, [255, 255, 255]),
				low = PAIRS.flatMap(([fg, bg]) => {
					const b = color(t.get(bg)!, t, page),
						f = color(t.get(fg)!, t, b),
						[hi, lo] = [lum(f), lum(b)].sort((p, q) => q - p) as [
							number,
							number,
						],
						r = (hi + 0.05) / (lo + 0.05);
					return r < 4.5 ? [`${name}:${fg}/${bg}:${r.toFixed(2)}`] : [];
				});
			expect(low).toEqual([]);
		}
	});
});
