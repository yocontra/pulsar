import { describe, expect, test } from "bun:test";
import { parseCodex } from "../src/harnesses/codex-transcript.ts";
import { newParseState } from "../src/transcripts/types.ts";

const ev = (item: object) =>
	JSON.stringify({
		timestamp: "2026-11-18T05:38:16.130Z",
		type: "event_msg",
		payload: { type: "item_completed", thread_id: "t1", turn_id: "u1", item },
	});
const parse = (...lines: string[]) =>
	parseCodex(lines.join("\n"), newParseState({ atStart: false }));

describe("Codex MCP tool calls and cell waits", () => {
	test("McpToolCall parses objects/strings, failed/isError, dedupes & skips AgentMessage", () => {
		const ok = parse(
			ev({
				type: "McpToolCall",
				id: "exec-1",
				server: "pulsar",
				tool: "set_identity",
				arguments: '{"activity":"Reviewing"}',
				status: "completed",
				result: { content: [{ type: "text", text: "You are codex@demo" }] },
			}),
		);
		expect([ok.map((e) => e.kind), ok[0]!.tool, ok[1]!.text]).toMatchObject([
			["tool_call", "tool_result"],
			{
				name: "mcp__pulsar__set_identity",
				callId: "exec-1",
				input: { activity: "Reviewing" },
			},
			"You are codex@demo",
		]);
		for (const [extra, expectedText] of [
			[
				{ status: "failed", error: "tool call timed out" },
				"tool call timed out",
			],
			[
				{
					status: "completed",
					result: {
						content: [{ type: "text", text: "no agent" }],
						isError: true,
					},
				},
				"no agent",
			],
		] as const) {
			expect(
				parse(
					ev({
						type: "McpToolCall",
						id: "exec-err",
						server: "pulsar",
						tool: "send",
						arguments: {},
						...extra,
					}),
				)[1],
			).toMatchObject({ text: expectedText, tool: { isError: true } });
		}

		const evs = parse(
			ev({
				type: "McpToolCall",
				id: "exec-5",
				server: "pulsar",
				tool: "wait",
				arguments: {},
				status: "completed",
				result: { content: [{ type: "text", text: "Nothing happened" }] },
			}),
			JSON.stringify({
				timestamp: "2026-11-18T05:38:15.000Z",
				type: "response_item",
				payload: {
					type: "function_call",
					name: "mcp__pulsar__wait",
					call_id: "exec-5",
					arguments: "{}",
				},
			}),
			JSON.stringify({
				timestamp: "2026-11-18T05:38:17.000Z",
				type: "response_item",
				payload: {
					type: "function_call_output",
					call_id: "exec-5",
					output: "Nothing happened",
				},
			}),
			ev({ type: "AgentMessage", id: "a" }),
		);
		expect([
			new Set(evs.filter((e) => e.kind === "tool_call").map((e) => e.id)).size,
			evs.filter((e) => e.kind === "tool_result").length,
		]).toEqual([1, 1]);
	});

	test("Codex cell waits only render when they exit or return output", () => {
		const state = newParseState({ atStart: false });
		const read = (payload: object) =>
			parseCodex(JSON.stringify({ type: "response_item", payload }), state);
		const call = (id: string, name = "wait", args = '{"cell_id":"g1:2"}') =>
			read({ type: "function_call", name, call_id: id, arguments: args });
		const res = (id: string, output: unknown) =>
			read({ type: "function_call_output", call_id: id, output });
		const poll = (s: object) =>
			`Script completed\nWall time 1.0 seconds\nOutput:\n${JSON.stringify({ chunk_id: "abc", output: "", ...s })}`;
		const out =
			"Script completed\nWall time 0.3 seconds\nOutput:\nTests passed";
		expect([
			call("run"),
			res(
				"run",
				"Script running with cell ID g1:2\nWall time 61.0 seconds\nOutput:\n",
			),
			call("term"),
			res("term", poll({ session_id: 42 })),
			call("exit"),
			res("exit", poll({ exit_code: 1 })).length,
			call("useful"),
			res("useful", [{ type: "input_text", text: out }]).map((e) => [
				e.kind,
				e.text,
			]),
			call("failed"),
			res("failed", "Unknown cell ID")[1]?.text,
			call("agents", "wait", '{"ids":["reviewer"]}').length,
		]).toEqual([
			[],
			[],
			[],
			[],
			[],
			2,
			[],
			[
				["tool_call", ""],
				["tool_result", out],
			],
			[],
			"Unknown cell ID",
			1,
		]);
	});
});
