import { describe, expect, test } from "bun:test";
import { fleetTable } from "../src/cli/fleet.ts";
import type { FleetStatus } from "../src/http/wire.ts";
import type { LagStats } from "../src/service/jobs.ts";
import {
	builtinsNote,
	doctorSummary,
	eventLoopNote,
	localTime,
} from "../src/setup/doctor.ts";
import { plainStyle as s } from "../src/style.ts";

const MACHINE = "384082fe-1111-4222-8333-444455556666";
const limit = (
	harness: string,
	account: string,
	usedPercent: number,
	extra: object = {},
) => ({
	harness,
	account,
	window: "weekly",
	label: "Weekly",
	usedPercent,
	reached: usedPercent >= 100,
	resetsAt: null,
	at: 0,
	plan: null,
	machine: MACHINE,
	...extra,
});
const fleet = (limits: ReturnType<typeof limit>[]): FleetStatus => ({
	machines: [
		{
			id: MACHINE,
			name: "laptop",
			online: true,
			totalAgents: 2,
			busyAgents: 1,
			needsYou: 1,
			loadRatio: 0.5,
		},
	],
	overlaps: [],
	limits: { limits, settings: { enabled: true, thresholds: [80] } },
	agents: [
		{
			id: "claude:a",
			name: "a",
			machine: "laptop",
			project: "pulsar",
			harness: "claude",
			state: "busy",
			rollingSummary: `Fixes the command line help ${"and more words ".repeat(12)}end`,
		},
		{
			id: "codex:b",
			name: "b",
			machine: "laptop",
			harness: "codex",
			state: "idle",
		},
	],
});

describe("pulsar fleet", () => {
	test("shows the account, not the machine id, and tells two limits of one harness apart", () => {
		// The accounts, windows and plans are those that src/usage makes.
		const text = fleetTable(
			fleet([
				limit("claude", "", 46, { window: "seven_day", plan: "Max" }),
				limit("antigravity", "gemini", 26, {
					window: "gemini-weekly",
					plan: "Gemini Models",
				}),
				limit("antigravity", "claude-and-gpt-models", 100, {
					window: "claude-weekly",
					plan: "Claude and GPT Models",
				}),
				limit("codex", "codex", 12, { window: "m10080", plan: "pro" }),
				limit("codex", "codex_other", 40, { window: "m10080", plan: "pro" }),
				limit("pi", "anthropic", 100, { window: "usage", label: "Usage" }),
				limit("pi", "anthropic", 100, { window: "daily", label: "Usage" }),
			]),
			"fleet",
			s,
			80,
		);
		expect(text.split("\n")).toEqual([
			"Machines (1)",
			"  laptop online · 2 agents, 1 busy, 1 need you, load 50%",
			"File overlaps none",
			"Limits",
			"  claude (Max) · Weekly                         46% used",
			"  antigravity (Gemini Models) · Weekly          26% used",
			"  antigravity (Claude and GPT Models) · Weekly  limit reached",
			"  codex codex (pro) · Weekly                    12% used",
			"  codex codex_other (pro) · Weekly              40% used",
			"  pi anthropic · Usage (usage)                  limit reached",
			"  pi anthropic · Usage (daily)                  limit reached",
			"Agents (2)",
			"  agent:a busy laptop/pulsar · Fixes the command line help and more words and…",
			"  agent:b idle laptop",
		]);
		expect(text).not.toContain("384082fe");
		expect(text.split("\n").filter((l) => l.length > 80)).toEqual([]);
	});

	test("cuts nothing without a terminal width, and names the machine when there are two", () => {
		const two = fleet([
			limit("claude", "", 10),
			limit("claude", "", 20, { machine: "other-id" }),
		]);
		two.machines.push({ ...two.machines[0]!, id: "other-id", name: "server" });
		const text = fleetTable(two, "fleet", s);
		expect(text).toContain("claude on laptop · Weekly  10% used");
		expect(text).toContain("claude on server · Weekly  20% used");
		expect(text).toContain("and more words end");
		expect(text).not.toContain("…");
		expect(fleetTable(two, "limits", s).split("\n")[0]).toBe("Limits");
	});
});

describe("pulsar doctor", () => {
	const now = new Date(2026, 11, 22, 21, 0).getTime();
	const lag: LagStats = {
		p50: 1,
		p99: 94.4,
		max: 27293.3,
		stalls: 8855,
		causes: { busy: 94, gc: 160, starved: 8601 },
		lastStall: {
			at: new Date(2026, 11, 22, 20, 53, 29).toISOString(),
			ms: 670,
			culprit: "scan:claude, scan:codex",
		},
	};

	test("the event-loop note is short by default, with a local time", () => {
		expect(eventLoopNote(lag, "short", now)).toBe(
			"event loop: 8855 stall(s) over 200 ms, longest 27293.3 ms, last 670 ms at 20:53 (-v shows the detail)",
		);
		expect(eventLoopNote(lag, "full", now)).toBe(
			"event loop: p99 94.4 ms, max 27293.3 ms; 8855 stall(s) over 200 ms (94 JS, 160 GC, 8601 starved of CPU), last 670 ms at 20:53 (running: scan:claude, scan:codex)",
		);
		expect(eventLoopNote(lag, "json", now)).toContain(lag.lastStall?.at ?? "-");
		expect(eventLoopNote({ ...lag, lastStall: null }, "short", now)).toBeNull();
		expect(localTime(new Date(2026, 11, 21, 9, 5).getTime(), now)).toBe(
			"2026-12-21 09:05",
		);
	});

	test("one note covers each newer harness, and the summary counts the checks", () => {
		expect(
			builtinsNote([
				{ label: "Claude Code", version: "2.1.356" },
				{ label: "Codex", version: "0.178.0" },
			]),
		).toBe(
			"built-in commands can differ in newer harness versions: Claude Code 2.1.356, Codex 0.178.0",
		);
		expect(builtinsNote([])).toBeNull();
		expect(
			doctorSummary([
				{ level: "ok" },
				{ level: "ok" },
				{ level: "note" },
				{ level: "bad" },
			]),
		).toBe("2 passed, 1 note, 1 problem");
		expect(doctorSummary([{ level: "ok" }])).toBe(
			"1 passed, 0 notes, 0 problems",
		);
	});
});
