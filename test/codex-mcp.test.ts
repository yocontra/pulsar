import { describe, expect, test } from "bun:test";
import { parseCodex } from "../src/harnesses/codex-transcript.ts";
import { newParseState } from "../src/transcripts/types.ts";

const mcpItem = (item: object) =>
	JSON.stringify({
		timestamp: "2026-11-18T05:38:16.130Z",
		type: "event_msg",
		payload: {
			type: "item_completed",
			thread_id: "t1",
			turn_id: "u1",
			item: { type: "McpToolCall", ...item },
		},
	});
const parse = (...lines: string[]) =>
	parseCodex(lines.join("\n"), newParseState({ atStart: false }));

describe("Codex MCP tool calls and cell waits", () => {
	test("McpToolCall parses objects/strings, failed/isError, dedupes response_item & skips AgentMessage", () => {
		const ok = parse(
			mcpItem({
				id: "exec-1",
				server: "pulsar",
				tool: "set_identity",
				arguments: { activity: "Reviewing", tags_add: ["pr:12"] },
				status: "completed",
				result: {
					content: [{ type: "text", text: "You are codex@demo (codex:1)" }],
				},
			}),
		);
		expect([ok.map((e) => e.kind), ok[0]!.tool, ok[1]!.text]).toMatchObject([
			["tool_call", "tool_result"],
			{
				name: "mcp__pulsar__set_identity",
				callId: "exec-1",
				input: { activity: "Reviewing", tags_add: ["pr:12"] },
			},
			"You are codex@demo (codex:1)",
		]);
		expect(ok[1]!.tool?.isError).toBeUndefined();
		expect(
			parse(
				mcpItem({
					id: "exec-2",
					server: "linear",
					tool: "create_issue",
					arguments: '{"title":"x"}',
					status: "completed",
					result: { content: [] },
				}),
			)[0]!.tool?.input,
		).toEqual({ title: "x" });
		expect(
			parse(
				mcpItem({
					id: "exec-3",
					server: "pulsar",
					tool: "send",
					arguments: {},
					status: "failed",
					error: "tool call timed out",
				}),
			)[1],
		).toMatchObject({ text: "tool call timed out", tool: { isError: true } });
		expect(
			parse(
				mcpItem({
					id: "exec-4",
					server: "pulsar",
					tool: "send",
					arguments: {},
					status: "completed",
					result: {
						content: [{ type: "text", text: "pulsar: no agent" }],
						isError: true,
					},
				}),
			)[1]!.tool?.isError,
		).toBe(true);

		const fn = JSON.stringify({
			timestamp: "2026-11-18T05:38:15.000Z",
			type: "response_item",
			payload: {
				type: "function_call",
				name: "mcp__pulsar__wait",
				call_id: "exec-5",
				arguments: "{}",
			},
		});
		const out = JSON.stringify({
			timestamp: "2026-11-18T05:38:17.000Z",
			type: "response_item",
			payload: {
				type: "function_call_output",
				call_id: "exec-5",
				output: "Nothing happened within 60s.",
			},
		});
		const item = mcpItem({
			id: "exec-5",
			server: "pulsar",
			tool: "wait",
			arguments: {},
			status: "completed",
			result: {
				content: [{ type: "text", text: "Nothing happened within 60s." }],
			},
		});
		for (const order of [
			[fn, item, out],
			[item, fn, out],
			[fn, out, item],
		]) {
			const evs = parse(...order);
			expect([
				new Set(evs.filter((e) => e.kind === "tool_call").map((e) => e.id))
					.size,
				evs.filter((e) => e.kind === "tool_result").length,
			]).toEqual([1, 1]);
		}
		expect(
			parse(
				JSON.stringify({
					timestamp: "2026-11-18T05:38:16.130Z",
					type: "event_msg",
					payload: {
						type: "item_completed",
						item: { type: "AgentMessage", id: "a" },
					},
				}),
			),
		).toEqual([]);
	});

	test("Codex cell waits only render when they exit or return output", () => {
		const state = newParseState({ atStart: false }),
			read = (payload: object) =>
				parseCodex(JSON.stringify({ type: "response_item", payload }), state),
			call = (id: string) =>
				read({
					type: "function_call",
					name: "wait",
					call_id: id,
					arguments: '{"cell_id":"g1:2"}',
				}),
			res = (id: string, output: unknown) =>
				read({ type: "function_call_output", call_id: id, output }),
			poll = (s: object) =>
				`Script completed\nWall time 1.0 seconds\nOutput:\n${JSON.stringify({ chunk_id: "abc", output: "", ...s })}`;
		for (const h of ["Script running with cell ID g1:2", "Script completed"]) {
			expect([
				call(h),
				res(h, `${h}\nWall time 61.0 seconds\nOutput:\n`),
			]).toEqual([[], []]);
		}
		expect([
			call("terminal"),
			res("terminal", poll({ session_id: 42 })),
		]).toEqual([[], []]);
		expect(call("exit")).toEqual([]);
		expect(res("exit", poll({ exit_code: 1 }))).toHaveLength(2);
		const output =
			"Script completed\nWall time 0.3 seconds\nOutput:\nTests passed";
		expect([
			call("useful"),
			res("useful", [{ type: "input_text", text: output }]).map((e) => [
				e.kind,
				e.text,
			]),
			call("failed"),
			res("failed", "Unknown cell ID")[1]?.text,
			read({
				type: "function_call",
				name: "wait",
				call_id: "agents",
				arguments: '{"ids":["reviewer"]}',
			}).length,
		]).toEqual([
			[],
			[
				["tool_call", ""],
				["tool_result", output],
			],
			[],
			"Unknown cell ID",
			1,
		]);
	});
});
