import { expect, test } from "bun:test";
import { fields } from "../src/harnesses/antigravity-proto.ts";
import { antigravityStepEvents } from "../src/harnesses/antigravity-steps.ts";
import { hasHistoricalEdits } from "../src/service/changes-history.ts";
import {
	TOOL_OUTPUT_CAP,
	type TranscriptEvent,
} from "../src/transcripts/types.ts";
import { pbField as f } from "./antigravity-harness.ts";

const base = { id: "session#4", ts: 123 };
const sessionId = "a0000000-0000-4000-8000-000000000001";
const read = (type: number, bytes: number[]) =>
	antigravityStepEvents(type, fields(Uint8Array.from(bytes)), base, sessionId);
const desc = (id: string, name: string, input: unknown) => [
	...f(1, id),
	...f(2, name),
	...f(3, JSON.stringify(input)),
	...f(7, [255]),
];

test("parallel tool pairing, cap, errors, interrupts, MCP redaction & multi-edit normalization", () => {
	const one = desc("a", "run_command", { CommandLine: "pwd" });
	const two = desc("b", "read_file", { Path: "a.txt" });
	const calls = read(15, f(20, [...f(7, one), ...f(7, two)]));
	expect(calls.map((e) => e.tool)).toMatchObject([
		{ callId: "a", name: "run_command", input: { command: "pwd" } },
		{ callId: "b", name: "read_file", input: { path: "a.txt" } },
	]);
	expect(new Set(calls.map((e) => e.id)).size).toBe(2);

	expect(
		read(132, [
			32,
			3,
			...f(5, f(4, two)),
			...f(140, f(2, [...f(1, "x".repeat(5000)), ...f(7, "priv")])),
		])[0],
	).toMatchObject({
		kind: "tool_result",
		text: "x".repeat(TOOL_OUTPUT_CAP),
		tool: { name: "read_file", callId: "b", truncated: true },
	});
	expect(
		read(132, [
			32,
			7,
			...f(5, f(4, one)),
			...f(31, f(2, "file does not exist")),
		])[0],
	).toMatchObject({
		text: "file does not exist",
		tool: { callId: "a", isError: true },
	});
	expect(read(132, [32, 6, ...f(5, f(4, one))])).toMatchObject([
		{
			kind: "tool_result",
			tool: { callId: "a", detail: { interrupted: true } },
		},
	]);
	expect(read(132, [32, 1, ...f(5, f(4, one))])).toEqual([]);

	const mcp = desc("a", "call_mcp_tool", {
		ServerName: "pulsar",
		ToolName: "respond",
		Arguments: { body: "hello", sourceProof: "private" },
	});
	const multi = desc("edit-multi", "edit_file", {
		Path: "src/app.ts",
		Edits: [{ Target: "oldA", Replacement: "newA" }],
	});
	expect(read(15, f(20, f(7, mcp)))[0]?.tool).toMatchObject({
		name: "mcp__pulsar__respond",
		input: { body: "hello" },
	});
	expect(read(15, f(20, f(7, multi)))[0]?.tool?.input).toEqual({
		path: "src/app.ts",
		edits: [{ old_string: "oldA", new_string: "newA" }],
	});
});

test("spawn receipts, peer messages, notifications & compaction dividers", () => {
	const id = "9543f974-94a8-4cab-94e7-4f0f5035ce79";
	const receipt = `Created At: 2026-11-29T21:32:51-07:00\nCreated the following subagent:\n${JSON.stringify({ conversationId: id }, null, 2)}\nDone.`;
	const detail = (name: string, status: number, text: string) =>
		read(132, [
			32,
			status,
			...f(5, f(4, desc("call", name, {}))),
			...f(140, f(2, f(1, text))),
		])[0]?.tool?.detail;
	expect(detail("invoke_subagent", 3, receipt)?.spawnedChildKey).toBe(id);
	expect(
		detail("invoke_subagent", 7, receipt)?.spawnedChildKey,
	).toBeUndefined();
	expect(
		detail("invoke_subagent", 3, `Quoted\n${receipt}`)?.spawnedChildKey,
	).toBeUndefined();

	const sender = "b0000000-0000-4000-8000-000000000002";
	const msg = (recipient: string, actor: string, title: string) =>
		read(
			101,
			f(114, [
				...f(1, "env"),
				...f(3, "agent_message"),
				...f(4, [
					...f(2, recipient),
					...f(3, actor),
					...f(4, "Review complete"),
					...f(10, f(1, title)),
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
	expect([
		msg(sender, sender, "Message from Reviewer"),
		msg(sessionId, "unknown", ""),
	]).toEqual([[], []]);

	const notice = (kind: string, text = "Review complete") =>
		read(101, f(114, [...f(1, "env"), ...f(3, kind), ...f(4, f(4, text))]));
	expect([
		notice("task_notification"),
		notice("work_efficiently_reminder"),
		read(17, f(24, f(3, [...f(1, "Quota reached"), ...f(3, "priv")]))),
	]).toMatchObject([
		[{ kind: "system", subtype: "task", text: "Review complete" }],
		[],
		[{ text: "Quota reached" }],
	]);
	expect(
		notice(
			"task_notification",
			'Task id "parent/task-505" finished with result:\nCommand exited with code 0.\n\nCommand output:\n  one',
		)[0],
	).toMatchObject({
		text: "  one",
		notice: {
			type: "background_job",
			status: "completed",
			summary: "Task 505 completed · exit 0",
		},
	});
	expect(
		notice(
			"task_notification",
			'Task id "parent/task-4" was canceled with result:\nTool execution was canceled',
		)[0],
	).toMatchObject({ notice: { summary: "Task 4 cancelled" } });

	const compact = f(5, "private context");
	expect(read(23, [32, 3, ...f(30, compact)])).toEqual([
		{
			...base,
			role: "system",
			kind: "system",
			subtype: "compacted",
			text: "Conversation compacted",
		},
	]);
	expect(read(23, [32, 2, ...f(30, compact)])).toEqual([]);
});

test("native transcript history pairs edit calls across pages on a clean worktree", async () => {
	const dir = process.cwd();
	const edit = desc("write-1", "edit_file", {
		Path: "example.txt",
		Target: "old",
		Replacement: "new",
	});
	const calls = read(15, f(20, f(7, edit)));
	const outcome = (status: number) =>
		read(132, [32, status, ...f(5, f(4, edit))]);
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
	expect([
		await scan(outcome(3)),
		await scan(outcome(7)),
		await scan(outcome(3).map((e) => ({ ...e, sidechain: "sibling" }))),
		await scan([]),
		await scan([], true),
	]).toEqual([true, false, false, false, null]);
});
