import { expect, test } from "bun:test";
import { fields } from "../src/harnesses/antigravity-proto.ts";
import { antigravityStepEvents } from "../src/harnesses/antigravity-steps.ts";
import { hasHistoricalEdits } from "../src/service/changes-history.ts";
import {
	TOOL_OUTPUT_CAP,
	type TranscriptEvent,
} from "../src/transcripts/types.ts";

function varint(value: number): number[] {
	return value < 128
		? [value]
		: [(value & 127) | 128, ...varint(Math.floor(value / 128))];
}
function field(id: number, content: string | number[]): number[] {
	const bytes =
		typeof content === "string" ? [...Buffer.from(content)] : content;
	return [...varint(id * 8 + 2), ...varint(bytes.length), ...bytes];
}
const base = { id: "session#4", ts: 123 };
const sessionId = "a0000000-0000-4000-8000-000000000001";
function read(type: number, bytes: number[]) {
	return antigravityStepEvents(
		type,
		fields(Uint8Array.from(bytes)),
		base,
		sessionId,
	);
}
function descriptor(id: string, name: string, input: unknown) {
	return [
		...field(1, id),
		...field(2, name),
		...field(3, JSON.stringify(input)),
		...field(7, [255]),
	];
}

test("native Antigravity pairs every parallel call with the corresponding result and caps output", () => {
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
		tool: { name: "read_file", callId: "b", truncated: true },
	});
	expect(result?.text).toBe("x".repeat(TOOL_OUTPUT_CAP));
	const [failed] = read(132, [
		32,
		7,
		...field(5, field(4, one)),
		...field(31, field(2, "file does not exist")),
	]);
	expect(failed).toMatchObject({
		text: "file does not exist",
		tool: { callId: "a", isError: true },
	});
	for (const status of [6, 12]) {
		expect(read(132, [32, status, ...field(5, field(4, one))])).toMatchObject([
			{
				kind: "tool_result",
				tool: { callId: "a", detail: { interrupted: true } },
			},
		]);
	}
	expect(read(132, [32, 1, ...field(5, field(4, one))])).toEqual([]);
});

test("only a successful native spawn receipt identifies its child", () => {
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
});

test("Antigravity renders the sender and body of a message addressed to this conversation", () => {
	const sender = "b0000000-0000-4000-8000-000000000002";
	const notice = (recipient: string, actor: string, title: string) =>
		field(114, [
			...field(1, "private transport envelope"),
			...field(3, "agent_message"),
			...field(4, [
				...field(2, recipient),
				...field(3, actor),
				...field(4, "Review complete"),
				...field(10, field(1, title)),
			]),
		]);
	expect(read(101, notice(sessionId, sender, "Message from Reviewer"))).toEqual(
		[
			{
				...base,
				role: "peer",
				kind: "peer",
				from: "Reviewer",
				senderAddress: sender,
				text: "Review complete",
			},
		],
	);
	expect(read(101, notice(sessionId, sender, ""))[0]?.from).toBe(sender);
	expect(read(101, notice(sender, sender, "Message from Reviewer"))).toEqual(
		[],
	);
	expect(read(101, notice(sessionId, "unknown", ""))).toEqual([]);
});

test("native Antigravity shows task notifications and user-facing errors and skips internal reminders", () => {
	const notification = (kind: string) =>
		field(114, [
			...field(1, "internal envelope"),
			...field(3, kind),
			...field(4, field(4, "Review complete")),
		]);
	expect(read(101, notification("task_notification"))).toMatchObject([
		{ kind: "system", subtype: "task", text: "Review complete" },
	]);
	expect(read(101, notification("work_efficiently_reminder"))).toEqual([]);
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
});

test("completed native checkpoints show the shared compaction divider without internal summaries", () => {
	const compact = field(5, "private context for the next turn");
	const event = read(23, [32, 3, ...field(30, compact)]);
	expect(event).toEqual([
		{
			...base,
			role: "system",
			kind: "system",
			subtype: "compacted",
			text: "Conversation compacted",
		},
	]);
	expect(read(23, [32, 3, ...field(30, [...compact, 72, 1])])).toEqual([]);
	expect(read(23, [32, 2, ...field(30, compact)])).toEqual([]);
	expect(read(23, [32, 3, ...field(30, [])])).toEqual([]);
});

test("task rows keep multiline command output behind a bounded completion title", () => {
	const notice = (text: string) =>
		read(
			101,
			field(114, [
				...field(3, "task_notification"),
				...field(4, field(4, text)),
			]),
		)[0];
	const output = "  one\n  two\nthree";
	for (const [code, status] of [
		[0, "completed"],
		[2, "failed"],
	] as const) {
		expect(
			notice(
				`Task id "parent/task-505" finished with result:\nCommand exited with code ${code}.\n\nCommand output:\n${output}`,
			),
		).toMatchObject({
			text: output,
			notice: {
				type: "background_job",
				status,
				summary: `Task 505 ${status} · exit ${code}`,
			},
		});
	}
	expect(
		notice(
			'Task id "parent/task-4" was canceled with result:\nTool execution was canceled',
		),
	).toMatchObject({
		text: "Tool execution was canceled",
		notice: { summary: "Task 4 cancelled" },
	});
});

test("native MCP calls use the shared tool presenter and remove the caller proof", () => {
	const tool = descriptor("a", "call_mcp_tool", {
		ServerName: "pulsar",
		ToolName: "respond",
		Arguments: { body: "hello", sourceProof: "private" },
	});
	const [e] = read(15, field(20, field(7, tool)));
	expect(e?.tool?.name).toBe("mcp__pulsar__respond");
	expect(e?.tool?.input).toEqual({ body: "hello" });
});

test("native multi-edit calls normalize Edits into shared edit pairs", () => {
	const multi = descriptor("edit-multi", "edit_file", {
		Path: "src/app.ts",
		Edits: [
			{ Target: "oldA", Replacement: "newA" },
			{ Target: "oldB", Replacement: "newB" },
		],
	});
	const [e] = read(15, field(20, field(7, multi)));
	expect(e?.tool?.input).toEqual({
		path: "src/app.ts",
		edits: [
			{ old_string: "oldA", new_string: "newA" },
			{ old_string: "oldB", new_string: "newB" },
		],
	});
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
