import { expect, test } from "bun:test";
import { realpathSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { AcpToolResults } from "../src/harnesses/acp-tool-results.ts";
import { acpTranscript } from "../src/harnesses/acp-transcript.ts";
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

test("OMP hashline results, paged history & recordedEdits", () =>
	withTempDir("pulsar-omp-hashline-", async (rawDir) => {
		const dir = realpathSync.native(rawDir);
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

		const agent = agentRecord({ id: "pi:parent/sub:child", cwd: dir });
		const res = await childChanges(
			agent,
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
		expect([res.summary.added, res.diff]).toEqual([
			3,
			expect.objectContaining({
				recordedFileLines: true,
				patch:
					"@@ -29,3 +29,4 @@\n |header\n \n+|new\n end\n@@ -94,1 +95,1 @@\n-old\n+updated\n",
			}),
		]);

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
		await writeFile(
			log,
			`${JSON.stringify({ id: "result", type: "message", message: { ...message, isError: true } })}\n`,
		);
		expect(
			await hasHistoricalEdits(
				{ source: { kind: "file", path: log }, parse: parsePi },
				dir,
				dir,
			),
		).toBe(false);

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
	}));

test("structured ACP edit reaches recorded child & historical changes", () =>
	withTempDir("pulsar-acp-edit-proof-", async (rawDir) => {
		const dir = realpathSync.native(rawDir);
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
		expect(
			await hasHistoricalEdits(
				{ source: { kind: "file", path: log }, parse: acpTranscript.parse },
				dir,
				dir,
			),
		).toBe(true);
		await writeFile(
			log,
			`${result.map((e) => JSON.stringify({ ...e, ts: 1, sidechain: "child" })).join("\n")}\n`,
		);
		expect(
			await hasHistoricalEdits(
				{ source: { kind: "file", path: log }, parse: acpTranscript.parse },
				dir,
				dir,
			),
		).toBe(false);
		const child = await childChanges(
			agentRecord({ id: "fixture:r/sub:a", cwd: dir }),
			"worktree",
			"user",
			async () => ({
				events: acpTranscript.parse(data, newParseState()),
				available: true,
				cursor: null,
			}),
			new ChildHistoryWindows(),
			"rev",
			undefined,
			"selected.ts",
		);
		expect([child.summary, child.diff]).toEqual([
			expect.objectContaining({ added: 1, removed: 1, total: 1 }),
			expect.objectContaining({
				patch: "@@ -1,1 +1,1 @@\n-old\n+new\n",
				recordedFileLines: true,
			}),
		]);
	}));
