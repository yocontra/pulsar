import { describe, expect, test } from "bun:test";
import type { LimitState } from "../src/http/wire.ts";
import {
	asOfText,
	blockingLimit,
	levelOf,
	parseThresholds,
	planText,
	reachedText,
	resetText,
	usedText,
	warningText,
	worst,
} from "../web/src/features/limits/text.ts";

/** The app's wording and levels for plan usage limits (web/src/features/limits). */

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

describe("limits in the app", () => {
	test("only a reached limit before its reset blocks the harness", () => {
		const now = 1_000_000;
		expect(blockingLimit([l(99)], now)).toBeNull();
		expect(blockingLimit([l(100, { resetsAt: now - 1 })], now)).toBeNull();
		const open = l(100, { resetsAt: null });
		expect(blockingLimit([l(50), open], now)).toBe(open);
		const later = l(100, { resetsAt: now + 60_000 });
		expect(blockingLimit([later], now)).toBe(later);
		const expired = l(100, { resetsAt: now - 1 });
		expect(blockingLimit([expired, later], now)).toBe(later);
		expect(blockingLimit([l(100, { resetsAt: now })], now)).toBeNull();
	});

	test("levels against the thresholds", () => {
		expect(levelOf(l(50), [80, 95])).toBe("ok");
		expect(levelOf(l(80), [80, 95])).toBe("near");
		expect(levelOf(l(95.5), [80, 95])).toBe("high");
		expect(levelOf(l(100), [80, 95])).toBe("reached");
		expect(levelOf(l(60), [])).toBe("ok");
	});

	test("the header shows the fullest limit past a threshold", () => {
		expect(worst([l(70)], [80, 95])).toBeNull();
		const five = l(91, { window: "m300", label: "5-hour" });
		expect(worst([l(85), five], [80, 95])).toBe(five);
		const hit = l(100, { harness: "claude", window: "seven_day" });
		expect(worst([five, hit], [80, 95])).toBe(hit);
	});

	test("plain sentences", () => {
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
		expect(usedText(l(62.4))).toBe("62% used");
		expect(usedText(l(100))).toBe("Limit reached");
		expect(resetText(null)).toBeNull();
		const now = new Date(2026, 10, 21, 9, 0).getTime();
		expect(resetText(now + 3_600_000, now)).toMatch(/^Resets 10:00/);
		expect(resetText(now + 2 * 86_400_000, now)).toMatch(/^Resets Mon /);
		expect(reachedText(now - 3_600_000, now)).toMatch(/^Reached 8:00/);
		expect(reachedText(now - 86_400_000, now)).toMatch(/^Reached Fri /);
	});

	test("thresholds typed in Settings", () => {
		expect(parseThresholds("80, 95")).toEqual([80, 95]);
		expect(parseThresholds("95% 80%")).toEqual([80, 95]);
		expect(parseThresholds("90,90")).toEqual([90]);
		for (const bad of ["", "0", "100", "50.5", "1 2 3 4", "abc"])
			expect(parseThresholds(bad)).toBeNull();
	});

	test("an old percentage says when it was read; a reached one does not", () => {
		const now = new Date(2026, 0, 7, 15, 0).getTime();
		expect(asOfText(l(40, { at: now - 30 * 60_000 }), now)).toBeNull();
		expect(asOfText(l(40, { at: now - 2 * 3_600_000 }), now)).toMatch(
			/^As of 1:00/,
		);
		expect(asOfText(l(40, { at: now - 2 * 86_400_000 }), now)).toMatch(
			/^As of \w{3} 3:00/,
		);
		expect(asOfText(l(100, { at: now - 2 * 86_400_000 }), now)).toBeNull();
	});

	test("the plan name, first letter upper case", () => {
		expect(planText("pro")).toBe("Pro");
		expect(planText("Test Plan")).toBe("Test Plan");
		expect(planText(null)).toBeNull();
		expect(planText("  ")).toBeNull();
	});
});
