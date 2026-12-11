import { builtinsFor } from "../../src/harnesses/builtins.ts";
import type * as W from "../../src/http/wire.ts";
import { MODES, parseCommand } from "../../src/service/controls.ts";

type AgentRow = { id: string; harness: string; yolo?: boolean };
const modeOf = new Map<string, string>();
const yoloOf = new Map<string, boolean>();
export const ranCommands: Array<{ agent: string; line: string }> = [];
const NOT_IN_TMUX = new Set(["cursor", "copilot"]);
const CUSTOM: W.CommandEntry[] = [
	{
		name: "ship",
		description: "Tag and ship a release",
		source: "project",
		args: "<version>",
	},
	{
		name: "standup",
		description: "Write my standup from today's commits",
		source: "user",
	},
	{
		name: "gh:review",
		description: "Review a PR the way reviewers will",
		source: "plugin",
		skill: true,
		plugin: "gh",
		args: "[pr]",
	},
	{
		name: "humanizer",
		description: "Rewrite text so it reads as written by a person",
		source: "user",
		skill: true,
	},
];

export function mockModes(a: AgentRow): W.AgentModes {
	const modes = MODES[a.harness] ?? [];
	const yolo = yoloOf.get(a.id) ?? Boolean(a.yolo);
	const canYolo = !NOT_IN_TMUX.has(a.harness);
	const flags = {
		...(yolo ? { yolo: true } : {}),
		...(canYolo ? { canYolo: true } : {}),
	};
	if (!modes.length)
		return {
			agentId: a.id,
			modes: [],
			current: null,
			live: false,
			canSwitch: false,
			reason: "This harness has no modes Pulsar can switch.",
			...flags,
		};
	return {
		agentId: a.id,
		modes,
		current: modeOf.get(a.id) ?? modes[0]?.id ?? null,
		live: true,
		canSwitch: true,
		...(a.harness === "opencode"
			? { note: "Switching may not update the terminal view." }
			: {}),
		...flags,
	};
}

export function mockSetYolo(a: AgentRow, enabled: boolean): W.YoloResult {
	yoloOf.set(a.id, enabled);
	a.yolo = enabled;
	return { agentId: a.id, yolo: enabled, approvedPending: 0 };
}

export function mockCommands(a: AgentRow): W.CommandCatalog {
	const runnable = !NOT_IN_TMUX.has(a.harness);
	const commands: W.CommandEntry[] = [
		...(builtinsFor(a.harness, null)?.commands ?? []).map(
			(b): W.CommandEntry => ({
				name: b.name,
				description: b.description,
				source: "builtin",
				...(b.args ? { args: b.args } : {}),
				...(b.dialog ? { dialog: true } : {}),
			}),
		),
		...CUSTOM,
	];
	return {
		agentId: a.id,
		harness: a.harness,
		commands,
		runnable,
		...(runnable
			? {}
			: {
					reason:
						"The agent does not run in tmux, so Pulsar cannot reach its terminal.",
				}),
	};
}

export function mockSetMode(a: AgentRow, mode: string): W.ControlResult {
	if (!(MODES[a.harness] ?? []).some((m) => m.id === mode))
		return {
			agentId: a.id,
			result: "unsupported",
			via: a.harness,
			detail: `no mode ${mode}`,
		};
	modeOf.set(a.id, mode);
	return { agentId: a.id, result: "ok", via: "tmux", mode };
}

export function mockRun(a: AgentRow, line: string): W.ControlResult {
	if (!parseCommand(line))
		return {
			agentId: a.id,
			result: "failed",
			via: "pulsar",
			detail: "A command is one line: / and a name, then its arguments.",
		};
	if (NOT_IN_TMUX.has(a.harness))
		return {
			agentId: a.id,
			result: "unsupported",
			via: "tmux",
			detail:
				"The agent does not run in tmux, so Pulsar cannot reach its terminal.",
		};
	ranCommands.push({ agent: a.id, line });
	return { agentId: a.id, result: "ok", via: "tmux" };
}
