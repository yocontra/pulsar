import { describe, expect, test } from "bun:test";
import { parsePi } from "../src/harnesses/pi-transcript.ts";
import { callLine, describeCall } from "../src/transcripts/describe.ts";
import {
	newParseState,
	type TranscriptEvent,
} from "../src/transcripts/types.ts";

let n = 0;
const line = (message: Record<string, unknown>) =>
	JSON.stringify({
		type: "message",
		id: `rec${++n}`,
		timestamp: "2026-11-10T13:00:00.000Z",
		message,
	});
const call = (id: string, name: string, args: Record<string, unknown>) =>
	line({
		role: "assistant",
		content: [{ type: "toolCall", id, name, arguments: args }],
	});
const result = (
	id: string,
	text: string,
	details?: Record<string, unknown>,
	isError = false,
) =>
	line({
		role: "toolResult",
		toolCallId: id,
		toolName: "write",
		content: [{ type: "text", text }],
		isError,
		...(details ? { details } : {}),
	});
const mcp = (
	tool: string,
	serverName: string,
	mcpToolName: string,
	args: Record<string, unknown>,
) => ({
	xdev: {
		tool,
		mode: "execute",
		args,
		tier: "write",
		inner: { serverName, mcpToolName, provider: "mcp" },
	},
});
const parse = (...lines: string[]) =>
	parsePi(
		`${lines.join("\n")}\n`,
		newParseState({ atStart: true, cwd: "/work/demo" }),
	);
const calls = (events: TranscriptEvent[]) => [
	...new Map(
		events.filter((e) => e.kind === "tool_call").map((e) => [e.id, e]),
	).values(),
];

describe("omp xd:// device writes and describeCall", () => {
	test("splits MCP write by result, learns underscored server names, and preserves errors", () => {
		const args = { folder: "Archive", item: 42, done: true };
		const ev1 = parse(
			call("c1", "write", {
				i: "Mark it done",
				path: "xd://mcp__demo_mail_mark_done",
				content: JSON.stringify({ ...args, i: "habit" }),
			}),
			result(
				"c1",
				'{"ok":true}',
				mcp("mcp__demo_mail_mark_done", "demo-mail", "mark_done", args),
			),
		);
		expect(ev1.find((e) => e.kind === "tool_call")!.tool).toMatchObject({
			name: "mcp__demo_mail_mark_done",
			input: args,
		});
		expect(calls(ev1)[0]!.tool).toMatchObject({
			name: "mcp__demo-mail__mark_done",
			input: args,
			done: true,
		});
		expect(calls(ev1)[0]!.tool?.summary).toStartWith(
			"Called demo-mail.mark_done",
		);
		expect(ev1.find((e) => e.kind === "tool_result")!).toMatchObject({
			tool: { name: "mcp__demo-mail__mark_done" },
			text: '{"ok":true}',
		});
		for (const e of ev1)
			expect(e.tool?.summary ?? "").not.toMatch(/Wrote|xd:\/\//);

		const [a, b, err] = calls(
			parse(
				call("a", "write", {
					path: "xd://mcp__my_db_tools_run_query",
					content: '{"sql":"select 1"}',
				}),
				result(
					"a",
					"1",
					mcp("mcp__my_db_tools_run_query", "my_db_tools", "run_query", {
						sql: "select 1",
					}),
				),
				call("b", "write", {
					path: "xd://mcp__my_db_tools_run_query",
					content: '{"sql":"select 2"}',
				}),
				call("f", "write", {
					path: "xd://mcp__demo_mail_mark_done",
					content: "not json",
				}),
				result(
					"f",
					"expects a JSON args object",
					{ xdev: { tool: "mcp__demo_mail_mark_done", mode: "execute" } },
					true,
				),
			),
		);
		expect([a!.tool?.name, b!.tool?.name, b!.tool?.done]).toEqual([
			"mcp__my_db_tools__run_query",
			"mcp__my_db_tools__run_query",
			undefined,
		]);
		expect(b!.tool?.summary).toStartWith("Called my_db_tools.run_query");
		expect(err!.tool).toMatchObject({
			name: "mcp__demo_mail_mark_done",
			input: { content: "not json" },
			isError: true,
		});
	});

	test("other devices, docs lookups, ordinary writes, and describeCall", () => {
		const [bash, propose, help, docs, root, regular] = calls(
			parse(
				call("d1", "write", {
					path: "xd://bash",
					content: '{"command":"ls -la"}',
				}),
				call("d2", "write", { path: "xd://propose", content: "# Plan\nstep" }),
				call("d3", "write", {
					path: "xd://mcp__demo_mail_mark_done",
					content: "?",
				}),
				call("d4", "read", { path: "xd://mcp__demo_mail_mark_done" }),
				call("d6", "read", { path: "xd://" }),
				call("w", "write", { path: "/work/demo/a.txt", content: "hi\n" }),
			),
		);
		expect(bash!.tool).toMatchObject({
			name: "bash",
			input: { command: "ls -la" },
			summary: "Ran `ls -la`",
		});
		expect(propose!.tool).toMatchObject({
			name: "propose",
			input: { content: "# Plan\nstep" },
		});
		expect([
			help!.tool?.name,
			help!.tool?.summary,
			docs!.tool?.summary,
			root!.tool?.summary,
		]).toEqual([
			"read",
			"Read docs for demo_mail_mark_done",
			"Read docs for demo_mail_mark_done",
			"Read docs for all tools",
		]);
		expect(regular!.tool).toMatchObject({
			name: "write",
			summary: "Wrote a.txt (1 line)",
		});
		expect(
			callLine(describeCall("mcp__demo-mail__mark_done", { item: "x" })),
		).toBe("Called demo-mail.mark_done · x");
		expect(callLine(describeCall("mcp__demo_mail_mark_done", {}))).toBe(
			"Called demo_mail_mark_done",
		);
	});
});
