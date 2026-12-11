import { expect, test } from "bun:test";
import { realpathSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { parsePi } from "../src/harnesses/pi-transcript.ts";
import { hasHistoricalEdits } from "../src/service/changes-history.ts";
import {
	ChildHistoryWindows,
	childChanges,
} from "../src/service/child-changes.ts";
import { recordedEdits } from "../src/transcripts/recorded-edits.ts";
import { newParseState } from "../src/transcripts/types.ts";
import { g } from "./git-repo.ts";
import { withTempDir } from "./helpers.ts";
import { agentRecord } from "./subagent-fixtures.ts";

test("OMP result owns the successful file edits even when the hashline call is on an older page", () =>
	withTempDir("pulsar-omp-hashline-", async (rawDir) => {
		const dir = realpathSync(rawDir);
		g(dir, "init", "-q");
		const call = JSON.stringify({
			type: "message",
			id: "call",
			message: {
				role: "assistant",
				content: [
					{
						type: "toolCall",
						id: "e",
						name: "edit",
						arguments: { input: "opaque" },
					},
				],
			},
		});
		const details = {
			perFileResults: [
				{
					path: "notes.md",
					op: "update",
					snapshotsPruned: true,
					diff: " 29||header\n 30|\n+31||new\n 31|end\n\n-94|old\n+95|updated",
				},
				{
					path: "renamed.ts",
					sourcePath: "before.ts",
					move: "renamed.ts",
					op: "update",
					diff: "-1|x\n+1|y",
				},
				{ path: "failed.ts", diff: "+1|no", isError: true },
			],
		};
		const message = {
			role: "toolResult",
			toolName: "edit",
			toolCallId: "e",
			isError: false,
			details,
			content: [{ type: "text", text: "Edited files" }],
		};
		const result = JSON.stringify({ type: "message", id: "result", message });
		const parse = (s: string) =>
			parsePi(s, newParseState({ cwd: dir, atStart: true }));
		const parsed = parse(result)[0]!;
		expect(parsed.tool?.detail?.edits?.map((e) => e.path)).toEqual([
			"notes.md",
			"renamed.ts",
		]);
		const inputFirst = await childChanges(
			agentRecord({ id: "pi:parent/sub:child", cwd: dir }),
			"worktree",
			"user",
			async () => ({
				available: true,
				cursor: null,
				events: parse(`${call}\n${result}`),
			}),
			new ChildHistoryWindows(),
			"fixture",
			undefined,
			"notes.md",
		);
		expect(inputFirst.summary.added).toBe(3);
		expect(inputFirst.diff).toMatchObject({
			recordedFileLines: true,
			patch:
				"@@ -29,3 +29,4 @@\n |header\n \n+|new\n end\n@@ -94,1 +95,1 @@\n-old\n+updated\n",
		});
		const agent = agentRecord({ id: "pi:parent/sub:child", cwd: dir });
		const windows = new ChildHistoryWindows();
		const page = async (_id: string, cursor?: string | null) => {
			const n = Number(cursor);
			return {
				available: true,
				cursor: n < 9 ? String(n + 1) : null,
				events: n === 0 ? [parsed] : n === 9 ? parse(call) : [],
			};
		};
		const first = (
			await childChanges(agent, "worktree", "user", page, windows, "revision")
		).summary;
		expect(first.files.map((f) => f.path)).toEqual(["notes.md", "renamed.ts"]);
		expect(first.added).toBe(3);
		const older = (
			await childChanges(
				agent,
				"worktree",
				"user",
				page,
				windows,
				"revision",
				first.nextCursor,
			)
		).summary;
		expect(older.files).toEqual([]);
		const log = join(dir, "session.jsonl");
		await writeFile(
			log,
			`${JSON.stringify({ type: "message", id: "result", message: { ...message, details: { ...details, oldText: "x".repeat(300000) } } })}\n`,
		);
		expect(
			await hasHistoricalEdits(
				{ source: { kind: "file", path: log }, parse: parsePi },
				dir,
				dir,
			),
		).toBe(true);
		for (const msg of [
			{ ...message, isError: true },
			{ ...message, details: { ...details, interrupted: true } },
		]) {
			const line = JSON.stringify({
				id: "result",
				type: "message",
				message: msg,
			});
			expect(parse(line)[0]?.tool?.detail?.edits).toBeUndefined();
			await writeFile(log, `${line}\n`);
			expect(
				await hasHistoricalEdits(
					{ source: { kind: "file", path: log }, parse: parsePi },
					dir,
					dir,
				),
			).toBe(false);
		}
	}));

test("pi's authoritative unified patch supplies its recorded filename and coordinates", () => {
	const patch =
		"--- src/file.ts\n+++ src/file.ts\n@@ -10,1 +10,1 @@\n---old\n+++new\n";
	expect(
		recordedEdits({ patch, diff: "unneeded", firstChangedLine: 10 }),
	).toEqual([
		{
			path: "src/file.ts",
			status: "modified",
			patch: patch.slice(patch.indexOf("@@")),
		},
	]);
	expect(
		recordedEdits({
			path: "huge",
			op: "update",
			diff: `+1|${"x".repeat(34000)}`,
			oldText: "before",
			newText: "after",
		}),
	).toEqual([{ path: "huge", status: "modified" }]);
	expect(recordedEdits({ path: "unknown", diff: "unrecognized line" })).toEqual(
		[{ path: "unknown", status: "modified" }],
	);
	expect(recordedEdits({ diff: "+1|no path" })).toBeUndefined();
});

test("a successful structured ACP edit with no recognizable name reaches recorded child and historical changes", () =>
	withTempDir("pulsar-acp-edit-proof-", async (rawDir) => {
		const { AcpToolResults } = await import(
			"../src/harnesses/acp-tool-results.ts"
		);
		const { acpTranscript } = await import(
			"../src/harnesses/acp-transcript.ts"
		);
		const dir = realpathSync(rawDir);
		g(dir, "init", "-q");
		const result = new AcpToolResults(4096).apply(
			{
				sessionUpdate: "tool_call",
				toolCallId: "call",
				title: "Vendor action",
				kind: "edit",
				status: "completed",
				content: [
					{
						type: "diff",
						path: join(dir, "selected.ts"),
						oldText: "old\n",
						newText: "new\n",
					},
				],
			},
			"fixture",
			true,
		);
		const log = join(dir, "acp.jsonl");
		const data = `${result.map((e) => JSON.stringify({ ...e, ts: 1 })).join("\n")}\n`;
		await writeFile(log, data);
		const hit = await hasHistoricalEdits(
			{ source: { kind: "file", path: log }, parse: acpTranscript.parse },
			dir,
			dir,
		);
		expect(hit).toBe(true);
		await writeFile(
			log,
			`${result
				.map((e) => JSON.stringify({ ...e, ts: 1, sidechain: "child" }))
				.join("\n")}\n`,
		);
		expect(
			await hasHistoricalEdits(
				{ source: { kind: "file", path: log }, parse: acpTranscript.parse },
				dir,
				dir,
			),
		).toBe(false);
		const events = acpTranscript.parse(data, newParseState());
		const child = await childChanges(
			agentRecord({ id: "fixture:r/sub:a", cwd: dir }),
			"worktree",
			"user",
			async () => ({ events, available: true, cursor: null }),
			new ChildHistoryWindows(),
			"rev",
			undefined,
			"selected.ts",
		);
		expect(child.summary).toMatchObject({ added: 1, removed: 1, total: 1 });
		expect(child.diff).toMatchObject({
			patch: "@@ -1,1 +1,1 @@\n-old\n+new\n",
			recordedFileLines: true,
		});
	}));
