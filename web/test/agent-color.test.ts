import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { NOTICE_COLORS } from "../../src/transcripts/types.ts";
import {
	AGENT_COLORS,
	agentColor,
	hashedColor,
	resolveColor,
} from "../src/lib/agent-color.ts";

describe("agentColor, resolveColor, and palette contrast", () => {
	test("palette parity, hashing, resolution precedence, and empty fallbacks", () => {
		expect([...AGENT_COLORS].sort()).toEqual([...NOTICE_COLORS].sort());
		for (const c of AGENT_COLORS)
			expect(agentColor({ color: c, name: "parser" })).toBe(c);
		expect(agentColor({ color: "chartreuse", name: "parser" })).toBe(
			hashedColor("parser"),
		);
		expect(agentColor({ color: null, name: "parser" })).toBe(
			hashedColor("parser"),
		);
		expect(hashedColor("Reviewer ")).toBe(hashedColor("reviewer"));
		expect(hashedColor("Find  other refresh callers")).toBe(
			hashedColor("find other refresh callers"),
		);
		expect([
			hashedColor("reviewer"),
			hashedColor("Find other refresh callers"),
			hashedColor("tester"),
			hashedColor("a"),
		]).toEqual(["green", "yellow", "pink", "purple"]);
		expect(
			new Set(Array.from({ length: 200 }, (_, i) => hashedColor(`agent-${i}`)))
				.size,
		).toBe(AGENT_COLORS.length);
		expect([agentColor({ name: "  " }), agentColor({})]).toEqual([null, null]);

		const rows = [
			{ name: "parser", color: "blue", callId: "toolu_1" },
			{ name: "Find other refresh callers", color: null, callId: "toolu_2" },
			{ name: "old-mate", color: null, callId: null },
		];
		expect(
			resolveColor({ rows }, { name: "Parse tags", callId: "toolu_1" }),
		).toBe("blue");
		expect(resolveColor({ rows }, { name: "Parser" })).toBe("blue");
		expect(resolveColor({ rows }, { name: "Find other refresh callers" })).toBe(
			hashedColor("Find other refresh callers"),
		);
		const again = [
			{ name: "mate", color: "red", state: "done", startedAt: 1 },
			{ name: "mate", color: "cyan", state: "idle", startedAt: 2 },
			{ name: "mate", color: "pink", state: "done", startedAt: 3 },
		];
		expect(resolveColor({ rows: again }, { name: "mate" })).toBe("cyan");
		expect(
			resolveColor(
				{ rows: again.filter((r) => r.state === "done") },
				{ name: "mate" },
			),
		).toBe("pink");
		expect(
			resolveColor(
				{ rows, senders: new Map([["old-mate", "pink" as const]]) },
				{ name: "old-mate" },
			),
		).toBe("pink");
		expect(
			new Set([
				agentColor(rows[0]!),
				resolveColor({ rows }, { callId: "toolu_1", name: "x" }),
				resolveColor({ rows }, { name: "parser" }),
				agentColor({ color: "blue", name: "parser" }),
			]),
		).toEqual(new Set(["blue"]));
		expect(resolveColor({}, { name: "reviewer" })).toBe(
			agentColor({ name: "reviewer", color: null }),
		);
	});

	test("every agent color has >= 3:1 contrast on light and dark surfaces", () => {
		const css = readFileSync(
			join(import.meta.dir, "../src/styles/tokens.css"),
			"utf8",
		);
		const block = (s: string) => {
			const i = css.indexOf(s);
			expect(i).toBeGreaterThanOrEqual(0);
			return css.slice(i, css.indexOf("\n}", i));
		};
		const hex = (src: string, name: string) =>
			new RegExp(`--${name}:\\s*(#[0-9a-f]{6})`, "i").exec(src)![1]!;
		const lum = (h: string) => {
			const [r, g, b] = [1, 3, 5].map((i) => {
				const c = Number.parseInt(h.slice(i, i + 2), 16) / 255;
				return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
			}) as [number, number, number];
			return 0.2126 * r + 0.7152 * g + 0.0722 * b;
		};
		const SURFACES = [
			"ds-bg",
			"ds-surface",
			"ds-surface-2",
			"ds-surface-3",
			"ds-surface-selected",
		];
		for (const [theme, src] of Object.entries({
			light: block(":where(:root) {"),
			"dark (system)": block("@media (prefers-color-scheme: dark)"),
			"dark (forced)": block(':where(:root[data-theme="dark"]) {'),
		})) {
			const low: string[] = [];
			for (const c of AGENT_COLORS)
				for (const s of SURFACES) {
					const [hi, lo] = [
						lum(hex(src, `ds-agent-${c}`)),
						lum(hex(src, s)),
					].sort((x, y) => y - x) as [number, number];
					const r = (hi + 0.05) / (lo + 0.05);
					if (r < 3) low.push(`${theme}:${c}/${s}:${r.toFixed(2)}`);
				}
			expect(low).toEqual([]);
		}
	});
});
