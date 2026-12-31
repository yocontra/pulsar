import { expect, test } from "bun:test";
import { mkdir, readFile, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { kimiManagedChildren } from "../src/harnesses/kimi-children.ts";
import { TranscriptTailer } from "../src/transcripts/tailer.ts";
import { newParseState } from "../src/transcripts/types.ts";
import { withEnv, withTempDir } from "./helpers.ts";
import { agentRecord } from "./subagent-fixtures.ts";

test("Kimi shows selected native child's prompt, calls, attachments & reply", () =>
	withTempDir("kimi-children-", async (root) => {
		await withEnv({ KIMI_CODE_HOME: root }, async () => {
			const sessionId = "session_a0000000-0000-4000-8000-000000000001";
			const parent = agentRecord({ harness: "kimi", sessionId });
			const dir = join(root, "sessions", "wd_work_test", sessionId);
			const home = (id: string) => join(dir, "agents", id);
			const agents = Object.fromEntries(
				["main", "agent-0", "agent-1"].map((id) => [
					id,
					{
						type: id === "main" ? "main" : "sub",
						homedir: home(id),
						parentAgentId: "main",
					},
				]),
			);
			await mkdir(home("agent-0"), { recursive: true });
			await mkdir(home("main"));
			await writeFile(
				join(home("main"), "wire.jsonl"),
				`${JSON.stringify({ type: "subagent.spawned", subagentId: "agent-0", parentAgentId: "main", subagentName: "coder", description: "Check saved billing totals" })}\n`,
			);
			await symlink(home("agent-0"), home("agent-1"));
			await writeFile(
				join(dir, "state.json"),
				JSON.stringify({ id: sessionId, agents }),
			);
			const make = (type: string, event: object) =>
				JSON.stringify({
					type,
					agentId: "agent-0",
					time: 1700000000000,
					...event,
				});
			const loop = (event: object) =>
				make("context.append_loop_event", { event });
			const png =
				"iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAIAAAB7QOjdAAAADUlEQVR4nGMwSpkGRAAHcwJZDZti7gAAAABJRU5ErkJggg==";
			const path = join(dir, "attachments", "f_fixture-notes.txt");
			const instruction = `Attached file "notes.txt" (text/plain, 3 bytes): ${path} — open it with the Read tool`;
			await writeFile(
				join(home("agent-0"), "wire.jsonl"),
				[
					make("turn.prompt", {
						promptId: "file",
						input: [
							{ type: "text", text: "Read these notes" },
							{ type: "text", text: instruction },
						],
						origin: {
							kind: "user",
							attachments: [
								{ name: "notes.txt", mediaType: "text/plain", size: 3, path },
							],
						},
					}),
					make("turn.prompt", {
						promptId: "picture",
						input: [
							{
								type: "image_url",
								imageUrl: { url: `data:image/png;base64,${png}` },
							},
						],
					}),
					make("profile.bind", { systemPrompt: "internal" }),
					loop({
						type: "content.part",
						uuid: "reason",
						part: { type: "think", text: "Review" },
					}),
					loop({
						type: "tool.call",
						uuid: "call",
						toolCallId: "1",
						name: "Read",
						args: { path: "a" },
					}),
					loop({
						type: "tool.result",
						toolCallId: "1",
						result: { output: "file contents" },
					}),
					loop({
						type: "content.part",
						uuid: "reply",
						part: { type: "text", text: "Finished" },
					}),
					make("turn.prompt", {
						agentId: "agent-1",
						promptId: "foreign",
						input: "sibling",
					}),
					make("turn.ended", {}),
				].join("\n"),
			);
			const driver = kimiManagedChildren.subagents!;
			const rows = await driver.list(parent);
			expect([rows.map((r) => r.key), rows[0]?.state, rows[0]?.name]).toEqual([
				["agent-0"],
				"done",
				"Check saved billing totals",
			]);
			const transcript = await driver.transcript!(parent, rows[0]!);
			expect(transcript?.source.kind).toBe("file");
			const tailer = new TranscriptTailer({ resolve: () => transcript });
			try {
				const imgId = (await tailer.read("kimi:root/sub:agent-0"))?.events.find(
					(r) => r.id === "picture",
				)?.images?.[0]?.id;
				expect(imgId).toEqual(expect.stringMatching(/\S/));
				expect(await tailer.image("kimi:root/sub:agent-0", imgId!)).toEqual({
					ok: true,
					mediaType: "image/png",
					data: Buffer.from(png, "base64"),
				});
			} finally {
				tailer.close();
			}
			const visible = transcript!.parse(
				await readFile(rows[0]!.file!, "utf8"),
				newParseState(),
			);
			expect(visible.map((e) => e.kind)).toContain("tool_result");
			expect(visible.filter((e) => e.text).map((e) => e.text)).toEqual([
				"Read these notes\nAttached file: notes.txt (3 bytes)",
				"Review",
				"file contents",
				"Finished",
			]);
		});
	}));
