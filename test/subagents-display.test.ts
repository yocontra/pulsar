import { describe, expect, test } from "bun:test";
import { cleanCounts } from "../src/federation/subagents.ts";
import type { SubagentRow, SubagentState } from "../src/http/wire.ts";
import {
	orderSubagents,
	setShowInactive,
	showInactive,
	subagentRole,
	subagentStateText,
	subagentsLabel,
	visibleSubagents,
} from "../web/src/lib/subagents.ts";

const NOW = 1_800_000_000_000;
const row = (
	key: string,
	state: SubagentState,
	o: Partial<SubagentRow> = {},
): SubagentRow => ({
	id: `claude:p/sub:${key}`,
	parentId: "claude:p",
	name: key,
	harness: "claude",
	kind: "task",
	color: null,
	agentType: null,
	description: null,
	state,
	startedAt: NOW - 60_000,
	updatedAt: NOW - 30_000,
	finishedAt: state === "done" ? NOW - 3 * 60_000 : null,
	callId: null,
	parentSubId: null,
	hasTranscript: true,
	messaging: { mode: "parent", note: "" },
	...o,
});

describe("subagents display", () => {
	test("visibility, ordering, role subtitle, state text, and toggle", () => {
		const rows = [row("a", "running"), row("b", "done"), row("c", "idle")];
		expect(visibleSubagents(rows, false).map((r) => r.name)).toEqual(["a"]);
		expect(visibleSubagents(rows, true)).toBe(rows);
		const waiting = row("needs", "idle", { needsYou: true });
		expect(visibleSubagents([waiting, row("sibling", "idle")], false)).toEqual([
			waiting,
		]);
		const tree = [
			row("parent", "done"),
			row("kid", "running", { parentSubId: "claude:p/sub:parent" }),
		];
		expect(orderSubagents(visibleSubagents(tree, false))).toEqual([
			{ sub: tree[1]!, level: 0 },
		]);
		expect(
			orderSubagents(visibleSubagents(tree, true)).map((x) => x.level),
		).toEqual([0, 1]);

		const loop = [
			row("a", "running", { parentSubId: "claude:p/sub:b" }),
			row("b", "running", { parentSubId: "claude:p/sub:a" }),
		];
		expect(orderSubagents(loop).map((x) => [x.sub.name, x.level])).toEqual([
			["a", 0],
			["b", 1],
		]);

		expect(showInactive.value).toBe(false);
		setShowInactive(true);
		expect(showInactive.value).toBe(true);
		setShowInactive(false);
		expect(
			subagentRole(row("reviewer", "idle", { agentType: " Reviewer " })),
		).toBeNull();
		expect(
			subagentRole(row("reviewer", "running", { agentType: "Explore" })),
		).toBe("Explore");
		expect(subagentStateText(waiting, NOW)).toBe("Needs you");
		expect(subagentStateText(row("a", "done"), NOW)).toBe("Finished 3m ago");
		expect(subagentStateText(row("a", "idle"), NOW)).toBe("Idle");
		expect(subagentStateText(row("a", "running"), NOW)).toBe("Running");
	});

	test("subagentsLabel & cleanCounts", () => {
		expect(subagentsLabel({ total: 2, running: 0, waiting: 1 }, false)).toBe(
			"1 waiting on you",
		);
		expect(subagentsLabel({ total: 4, running: 1, done: 2 }, true)).toBe(
			"4 subagents · 1 running",
		);
		expect(subagentsLabel({ total: 1, running: 0, done: 1 }, true)).toBe(
			"1 subagent",
		);
		expect(subagentsLabel({ total: 5, running: 2, done: 3 }, false)).toBe(
			"2 running subagents",
		);
		expect(subagentsLabel({ total: 4, running: 1, done: 2 }, false)).toBe(
			"1 running subagent",
		);
		expect(subagentsLabel({ total: 3, running: 0, done: 3 }, false)).toBeNull();
		expect(subagentsLabel(undefined, true)).toBeNull();
		expect(subagentsLabel({ total: 3, running: 1 }, false)).toBe(
			"1 running subagent",
		);
		expect(subagentsLabel({ total: 3, running: 0 }, false)).toBeNull();
		expect(subagentsLabel({ total: 3, running: 0 }, true)).toBe("3 subagents");

		expect(cleanCounts({ total: 3, running: 1, done: 2 })).toEqual({
			total: 3,
			running: 1,
			done: 2,
		});
		expect(cleanCounts({ total: 3, running: 1, done: 99 })).toEqual({
			total: 3,
			running: 1,
			done: 2,
		});
		expect(cleanCounts({ total: 3, running: 1 })).toEqual({
			total: 3,
			running: 1,
		});
		expect(cleanCounts({ total: 3, running: 1, done: "x" })).toEqual({
			total: 3,
			running: 1,
			done: 0,
		});
	});
});
