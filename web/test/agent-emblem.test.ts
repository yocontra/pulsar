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
	test("an agent id always gives the same emblem, and ids get different ones", () => {
		// A published FNV-1a test vector.
		expect(fnv1a64("a")).toBe(0xaf63dc4c8601ec8cn);
		expect(
			["agent-alpha", "claude:one", "claude:two"].map(
				(id) => emblemTraits(id).hueIndex,
			),
		).toEqual([9, 1, 4]);
		expect(emblemHue("agent-alpha")).toEqual(EMBLEM_HUES[9]!);
		expect(emblemCss("agent-alpha")).toBe("rgba(176,138,252,1)");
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
