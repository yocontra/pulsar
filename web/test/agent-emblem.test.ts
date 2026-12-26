import { describe, expect, test } from "bun:test";
import {
	EMBLEM_HUES,
	emblemCss,
	emblemHue,
	emblemTraits,
	fnv1a64,
	moodOf,
} from "../src/mobile/emblem.ts";

describe("Pulsar agent emblem engine", () => {
	test("fnv1a64 and emblemTraits are deterministic per agent id", () => {
		expect(fnv1a64("claude:abc")).toBe(fnv1a64("claude:abc"));
		expect(fnv1a64("claude:one")).not.toBe(fnv1a64("claude:two"));

		const a = emblemTraits("agent-alpha");
		const b = emblemTraits("agent-alpha");
		expect(a).toEqual(b);
		expect(a.hueIndex).toBeGreaterThanOrEqual(0);
		expect(a.hueIndex).toBeLessThan(EMBLEM_HUES.length);
		expect(emblemHue("agent-alpha")).toEqual(EMBLEM_HUES[a.hueIndex]!);
		expect(emblemCss("agent-alpha")).toMatch(/^rgba\(\d+,\d+,\d+,1\)$/);
	});

	test("moodOf maps AgentState and archived flags cleanly", () => {
		expect(moodOf({ state: "needs-you" })).toBe("waiting");
		expect(moodOf({ state: "busy" })).toBe("working");
		expect(moodOf({ state: "idle" })).toBe("idle");
		expect(moodOf({ state: "offline" })).toBe("asleep");
		expect(moodOf({ state: "unknown" })).toBe("asleep");
		expect(moodOf({ state: "busy", archived: true })).toBe("asleep");
		expect(moodOf({ state: "idle", softArchived: true })).toBe("asleep");
	});
});
