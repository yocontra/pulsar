import { expect, test } from "bun:test";
import { matches, parseSelector } from "../../src/selector.ts";
import type { PublicAgent } from "../../src/types.ts";
import { groupSelector } from "../src/mobile/projectGroup.ts";
import { makeAgentRow } from "./helpers.tsx";

test("a project group opens a broadcast to its own agents only", () => {
	const agents = [
		makeAgentRow("claude:1", { project: null }),
		makeAgentRow("claude:2", { project: null }),
		makeAgentRow("claude:3", { project: "General" }),
		makeAgentRow("claude:4", { project: "api" }),
	];
	const reached = (selector: string) =>
		agents
			.filter((a) =>
				matches(a as unknown as PublicAgent, parseSelector(selector)),
			)
			.map((a) => a.id);
	expect(reached(groupSelector("", agents.slice(0, 2)))).toEqual([
		"claude:1",
		"claude:2",
	]);
	expect(reached(groupSelector("General", [agents[2]!]))).toEqual(["claude:3"]);
});
