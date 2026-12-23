import { describe, expect, test } from "bun:test";
import { everyText, targetText } from "../src/features/rooms/copy.ts";

describe("schedule copy", () => {
	test("an interval reads in the largest whole unit", () => {
		expect(everyText(60)).toBe("Every minute");
		expect(everyText(120)).toBe("Every 2 minutes");
		expect(everyText(3600)).toBe("Every hour");
		expect(everyText(86400 * 2)).toBe("Every 2 days");
		expect(everyText(90)).toBe("Every 90 seconds");
	});

	test("a target shows a name and never its address", () => {
		const names = {
			agents: new Map([["claude:1f", "apparish-auth"]]),
			groups: new Map([["swarm-auth", "Auth Migration Swarm"]]),
			lists: new Map([["auth-rollout", "Auth rollout"]]),
		};
		expect(targetText("lane:auth-rollout", names)).toBe(
			"Task list Auth rollout",
		);
		expect(targetText("agent:claude:1f", names)).toBe("Agent apparish-auth");
		expect(targetText("room:swarm-auth", names)).toBe(
			"Group Auth Migration Swarm",
		);
		expect(targetText("workflow:release-check", names)).toBe(
			"Workflow release-check",
		);
		for (const t of ["agent:gone", "room:gone", "lane:x", "select:project=a"])
			expect(targetText(t, names)).not.toMatch(/gone|lane:|select:|project=/);
	});
});
