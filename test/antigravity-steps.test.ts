import { expect, test } from "bun:test";
import { fields } from "../src/harnesses/antigravity-proto.ts";
import { antigravityStepEvents } from "../src/harnesses/antigravity-steps.ts";
import { hasHistoricalEdits } from "../src/service/changes-history.ts";
import {
	TOOL_OUTPUT_CAP,
	type TranscriptEvent,
} from "../src/transcripts/types.ts";
import { pbField as field } from "./antigravity-harness.ts";

const base = { id: "session#4", ts: 123 };
const sessionId = "a0000000-0000-4000-8000-000000000001";
const read = (type: number, bytes: number[]) =>
	antigravityStepEvents(type, fields(Uint8Array.from(bytes)), base, sessionId);
const descriptor = (id: string, name: string, input: unknown) => [
	...field(1, id),
	...field(2, name),
	...field(3, JSON.stringify(input)),
	...field(7, [255]),
];

test("parallel tool pairing, cap, errors, interrupts, MCP redaction & multi-edit normalization", () => {
	const one = descriptor("a", "run_command", { CommandLine: "pwd" });
	const two = descriptor("b", "read_file", { Path: "a.txt" });
	const calls = read(15, field(20, [...field(7, one), ...field(7, two)]));
	expect(calls.map((e) => e.tool)).toMatchObject([
		{ callId: "a", name: "run_command", input: { command: "pwd" } },
		{ callId: "b", name: "read_file", input: { path: "a.txt" } },
	]);
	expect(new Set(calls.map((e) => e.id)).size).toBe(2);

	const [result] = read(132, [
		32,
		3,
		...field(5, field(4, two)),
		...field(
			140,
			field(2, [
				...field(1, "x".repeat(5000)),
				...field(7, "private diagnostics"),
			]),
		),
	]);
	expect(result).toMatchObject({
		kind: "tool_result",
		text: "x".repeat(TOOL_OUTPUT_CAP),
		tool: { name: "read_file", callId: "b", truncated: true },
	});
	expect(
		read(132, [
			32,
			7,
			...field(5, field(4, one)),
			...field(31, field(2, "file does not exist")),
		])[0],
	).toMatchObject({
		text: "file does not exist",
		tool: { callId: "a", isError: true },
	});
	for (const status of [6, 12])
		expect(read(132, [32, status, ...field(5, field(4, one))])).toMatchObject([
			{
				kind: "tool_result",
				tool: { callId: "a", detail: { interrupted: true } },
			},
		]);
	expect(read(132, [32, 1, ...field(5, field(4, one))])).toEqual([]);

	const mcp = descriptor("a", "call_mcp_tool", {
		ServerName: "pulsar",
		ToolName: "respond",
		Arguments: { body: "hello", sourceProof: "private" },
	});
	expect(read(15, field(20, field(7, mcp)))[0]?.tool).toMatchObject({
		name: "mcp__pulsar__respond",
		input: { body: "hello" },
	});

	const multi = descriptor("edit-multi", "edit_file", {
		Path: "src/app.ts",
		Edits: [
			{ Target: "oldA", Replacement: "newA" },
			{ Target: "oldB", Replacement: "newB" },
		],
	});
	expect(read(15, field(20, field(7, multi)))[0]?.tool?.input).toEqual({
		path: "src/app.ts",
		edits: [
			{ old_string: "oldA", new_string: "newA" },
			{ old_string: "oldB", new_string: "newB" },
		],
	});
});

test("spawn receipts, peer messages, notifications, errors & compaction dividers", () => {
	const id = "9543f974-94a8-4cab-94e7-4f0f5035ce79";
	const receipt = `Created At: 2026-11-29T21:32:51-07:00\nCompleted At: 2026-11-29T21:32:52-07:00\nCreated the following subagent:\n${JSON.stringify({ conversationId: id }, null, 2)}\nThe subagent will send you a message.`;
	const detail = (name: string, status: number, text: string) =>
		read(132, [
			32,
			status,
			...field(5, field(4, descriptor("call", name, {}))),
			...field(140, field(2, field(1, text))),
		])[0]?.tool?.detail;
	expect(detail("invoke_subagent", 3, receipt)?.spawnedChildKey).toBe(id);
	for (const [name, status, text] of [
		["read_file", 3, receipt],
		["invoke_subagent", 7, receipt],
		["invoke_subagent", 6, receipt],
		["invoke_subagent", 3, `Quoted result\n${receipt}`],
		["invoke_subagent", 3, receipt.replace(id, "unknown")],
	] as const)
		expect(detail(name, status, text)?.spawnedChildKey).toBeUndefined();

	const sender = "b0000000-0000-4000-8000-000000000002";
	const msg = (recipient: string, actor: string, title: string) =>
		read(
			101,
			field(114, [
				...field(1, "private transport envelope"),
				...field(3, "agent_message"),
				...field(4, [
					...field(2, recipient),
					...field(3, actor),
					...field(4, "Review complete"),
					...field(10, field(1, title)),
				]),
			]),
		);
	expect(msg(sessionId, sender, "Message from Reviewer")).toEqual([
		{
			...base,
			role: "peer",
			kind: "peer",
			from: "Reviewer",
			senderAddress: sender,
			text: "Review complete",
		},
	]);
	expect(msg(sessionId, sender, "")[0]?.from).toBe(sender);
	expect(msg(sender, sender, "Message from Reviewer")).toEqual([]);
	expect(msg(sessionId, "unknown", "")).toEqual([]);

	const notice = (kind: string, text = "Review complete") =>
		read(
			101,
			field(114, [
				...field(1, "internal envelope"),
				...field(3, kind),
				...field(4, field(4, text)),
			]),
		);
	expect(notice("task_notification")).toMatchObject([
		{ kind: "system", subtype: "task", text: "Review complete" },
	]);
	expect(notice("work_efficiently_reminder")).toEqual([]);
	expect(
		read(
			17,
			field(
				24,
				field(3, [
					...field(1, "Quota reached"),
					...field(3, "private diagnostics"),
				]),
			),
		),
	).toMatchObject([{ text: "Quota reached" }]);

	const output = "  one\n  two\nthree";
	for (const [code, status] of [
		[0, "completed"],
		[2, "failed"],
	] as const)
		expect(
			notice(
				"task_notification",
				`Task id "parent/task-505" finished with result:\nCommand exited with code ${code}.\n\nCommand output:\n${output}`,
			)[0],
		).toMatchObject({
			text: output,
			notice: {
				type: "background_job",
				status,
				summary: `Task 505 ${status} · exit ${code}`,
			},
		});
	expect(
		notice(
			"task_notification",
			'Task id "parent/task-4" was canceled with result:\nTool execution was canceled',
		)[0],
	).toMatchObject({
		text: "Tool execution was canceled",
		notice: { summary: "Task 4 cancelled" },
	});

	const compact = field(5, "private context for the next turn");
	expect(read(23, [32, 3, ...field(30, compact)])).toEqual([
		{
			...base,
			role: "system",
			kind: "system",
			subtype: "compacted",
			text: "Conversation compacted",
		},
	]);
	for (const bad of [
		[32, 3, ...field(30, [...compact, 72, 1])],
		[32, 2, ...field(30, compact)],
		[32, 3, ...field(30, [])],
	])
		expect(read(23, bad)).toEqual([]);
});

test("native transcript history pairs edit calls across pages on a clean worktree", async () => {
	const dir = process.cwd();
	const edit = descriptor("write-1", "edit_file", {
		Path: "example.txt",
		Target: "old",
		Replacement: "new",
	});
	const calls = read(15, field(20, field(7, edit)));
	const outcome = (status: number) =>
		read(132, [32, status, ...field(5, field(4, edit))]);
	const scan = (events: TranscriptEvent[], again = false) =>
		hasHistoricalEdits(
			{
				source: {
					kind: "poll",
					fetch: async (cursor) =>
						cursor
							? { events: calls, cursor: again ? "older" : null }
							: { events, cursor: "older" },
				},
				parse: () => [],
			},
			dir,
			dir,
		);
	expect(await scan(outcome(3))).toBe(true);
	expect(await scan(outcome(7))).toBe(false);
	expect(await scan(outcome(6))).toBe(false);
	expect(
		await scan(outcome(3).map((e) => ({ ...e, sidechain: "sibling" }))),
	).toBe(false);
	expect(await scan([])).toBe(false);
	expect(await scan([], true)).toBeNull();
});
