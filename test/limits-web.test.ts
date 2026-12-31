import { expect, test } from "bun:test";
import type { LimitState } from "../src/http/wire.ts";
import {
	asOfText,
	blockingLimit,
	levelOf,
	planText,
	reachedText,
	resetText,
	sortLimits,
	usedText,
	warningText,
	worst,
} from "../web/src/features/limits/text.ts";

const l = (used: number, o: Partial<LimitState> = {}): LimitState => ({
	harness: "codex",
	account: "codex",
	window: "m10080",
	label: "Weekly",
	usedPercent: used,
	reached: used >= 100,
	resetsAt: null,
	at: 0,
	plan: null,
	...o,
});

test("limits formatting, blocking, thresholds, and worst selection", () => {
	const now = 1_000_000;
	const open = l(100, { resetsAt: null });
	const later = l(100, { resetsAt: now + 60_000 });
	const expired = l(100, { resetsAt: now - 1 });
	expect([
		blockingLimit([l(99)], now),
		blockingLimit([expired], now),
		blockingLimit([l(50), open], now),
		blockingLimit([expired, later], now),
	]).toEqual([null, null, open, later]);
	expect([
		levelOf(l(50), [80, 95]),
		levelOf(l(80), [80, 95]),
		levelOf(l(95.5), [80, 95]),
		levelOf(l(100), [80, 95]),
	]).toEqual(["ok", "near", "high", "reached"]);

	const five = l(91, { window: "m300", label: "5-hour" });
	const hit = l(100, { harness: "claude", window: "seven_day" });
	expect([
		worst([l(70)], [80, 95]),
		worst([l(85), five], [80, 95]),
		worst([five, hit], [80, 95]),
	]).toEqual([null, five, hit]);

	const ref = new Date(2026, 10, 21, 9, 0).getTime();
	expect(
		warningText(
			{
				harness: "codex",
				label: "Weekly",
				level: 95,
				reached: false,
				usedPercent: 96.4,
				resetsAt: null,
			},
			"Codex",
		),
	).toBe("Codex is at 96% of its weekly limit");
	expect(
		warningText(
			{
				harness: "claude",
				label: "5-hour",
				level: 100,
				reached: true,
				usedPercent: 100,
				resetsAt: null,
			},
			"Claude Code",
		),
	).toBe("Claude Code hit its 5-hour limit");
	expect([usedText(l(62.4)), usedText(l(100)), resetText(null)]).toEqual([
		"62% used",
		"Limit reached",
		null,
	]);
	expect(resetText(ref + 3_600_000, ref)).toMatch(/^Resets 10:00/);
	expect(resetText(ref + 2 * 86_400_000, ref)).toMatch(/^Resets Mon /);
	expect(reachedText(ref - 3_600_000, ref)).toMatch(/^Reached 8:00/);
	expect(reachedText(ref - 86_400_000, ref)).toMatch(/^Reached Fri /);
	const asRef = new Date(2026, 0, 7, 15, 0).getTime();
	expect(asOfText(l(40, { at: asRef - 30 * 60_000 }), asRef)).toBeNull();
	expect(asOfText(l(40, { at: asRef - 2 * 3_600_000 }), asRef)).toMatch(
		/^As of 1:00/,
	);
	expect(asOfText(l(100, { at: asRef - 2 * 86_400_000 }), asRef)).toBeNull();
	expect([planText("pro"), planText("Test Plan"), planText(null)]).toEqual([
		"Pro",
		"Test Plan",
		null,
	]);

	const grouped = sortLimits([
		l(1, {
			harness: "antigravity",
			account: "gemini",
			window: "gemini-weekly",
			label: "Weekly",
			plan: "Gemini Models",
		}),
		l(100, {
			harness: "antigravity",
			account: "claude-and-gpt-models",
			window: "3p-weekly",
			label: "Weekly",
			plan: "Claude and GPT models",
		}),
		l(1, {
			harness: "antigravity",
			account: "gemini",
			window: "gemini-5h",
			label: "5-hour",
			plan: "Gemini Models",
		}),
		l(0, {
			harness: "antigravity",
			account: "claude-and-gpt-models",
			window: "3p-5h",
			label: "5-hour",
			plan: "Claude and GPT models",
		}),
		l(40, {
			harness: "codex",
			account: "codex",
			window: "m300",
			label: "5-hour",
		}),
		l(80, {
			harness: "codex",
			account: "codex",
			window: "m10080",
			label: "Weekly",
		}),
	]);
	expect(grouped.map((x) => `${x.harness}:${x.account}:${x.window}`)).toEqual([
		"antigravity:claude-and-gpt-models:3p-weekly",
		"antigravity:claude-and-gpt-models:3p-5h",
		"antigravity:gemini:gemini-5h",
		"antigravity:gemini:gemini-weekly",
		"codex:codex:m10080",
		"codex:codex:m300",
	]);
});
