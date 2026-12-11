import { expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
	listArchivedOpencodeChildren,
	opencodeActivity,
	opencodeDbPath,
	opencodeTranscript,
} from "../src/harnesses/opencode-transcript.ts";
import { withEnv, withTempDir } from "./helpers.ts";

test("OpenCode history reads selected session, pages by cursor, follows tool updates & ancestry", () =>
	withTempDir("pulsar-opencode-", async (dir) => {
		await withEnv({ XDG_DATA_HOME: dir }, async () => {
			mkdirSync(join(dir, "opencode"));
			const db = new DatabaseSync(opencodeDbPath());
			try {
				db.exec(
					"CREATE TABLE session_v2(id TEXT PRIMARY KEY,parent_id TEXT,title TEXT,directory TEXT,time_created INTEGER,time_updated INTEGER); CREATE TABLE session_message(id TEXT,session_id TEXT,seq INTEGER,time_created INTEGER,time_updated INTEGER,type TEXT,data TEXT); INSERT INTO session_v2(id) VALUES ('ses_child'),('ses_parent')",
				);
				const add = db.prepare(
					"INSERT INTO session_message VALUES (?,?,?,?,?,?,?)",
				);
				for (let i = 0; i < 42; i++)
					add.run(
						`u${i}`,
						"ses_child",
						i,
						i,
						i,
						"user",
						JSON.stringify({ text: `Message ${i}` }),
					);
				add.run(
					"ses_parent",
					"ses_parent",
					0,
					0,
					0,
					"user",
					'{"text":"Parent private"}',
				);
				const tool = (done: boolean) =>
					JSON.stringify({
						model: { id: "local" },
						content: [
							{
								type: "tool",
								name: "bash",
								id: "call",
								state: done
									? {
											status: "completed",
											input: { command: "pwd" },
											content: [{ type: "text", text: "/work" }],
										}
									: { status: "running", input: { command: "pwd" } },
							},
						],
					});
				add.run("a", "ses_child", 42, 50, 50, "assistant", tool(false));
				expect([
					opencodeActivity("ses_child"),
					opencodeActivity("ses_parent"),
					opencodeActivity("ses_missing"),
				]).toEqual(["Requested a command", "Received a prompt", null]);

				const locate = (sessionId: string) =>
					opencodeTranscript.locate({
						harness: "opencode",
						sessionId,
						cwd: "/work",
					});
				expect(await locate("missing")).toBeNull();
				const source = await locate("ses_child");
				if (source?.kind !== "poll" || !source.poll)
					throw new Error("Expected live transcript");
				const page = await source.fetch(null);
				expect(page.events).toHaveLength(40);
				expect(page.events.at(-1)).toMatchObject({
					kind: "tool_call",
					model: "local",
					tool: { callId: "call" },
				});
				expect(
					(await source.fetch(page.cursor)).events.map((e) => e.text),
				).toEqual(["Message 0", "Message 1", "Message 2"]);
				await source.poll();
				expect(await source.poll()).toBeNull();

				db.prepare(
					"UPDATE session_message SET data=?,time_updated=51 WHERE id='a'",
				).run(tool(true));
				expect(opencodeActivity("ses_child")).toBe("Ran a command");
				const updated = await source.poll();
				expect(updated?.events.at(-2)).toMatchObject({
					id: page.events.at(-1)!.id,
					tool: { done: true },
				});
				expect(updated?.events.at(-1)).toMatchObject({
					kind: "tool_result",
					text: "/work",
				});

				db.exec(
					"INSERT INTO session_v2 VALUES ('ses_root',NULL,'Same title','/work/root',1,2),('ses_decoy',NULL,'Same title','/work/root',1,2),('ses_nested','ses_child','Same title','/work/nested',1,2),('ses_direct','ses_root','Same title','/work/selected',1,2),('ses_nested2','ses_direct','Same title','/work/nested',1,2),('ses_foreign','ses_decoy','Same title','/work/unrelated',1,2);",
				);
				expect(
					(await listArchivedOpencodeChildren("ses_root")).map(
						({ key, parentKey, cwd }) => [key, parentKey, cwd],
					),
				).toEqual([
					["ses_direct", null, "/work/selected"],
					["ses_nested2", "ses_direct", "/work/nested"],
				]);
				expect(
					(await listArchivedOpencodeChildren("ses_root", "ses_nested2"))[0]
						?.key,
				).toBe("ses_nested2");
				expect(
					await listArchivedOpencodeChildren("ses_root", "ses_foreign"),
				).toEqual([]);
			} finally {
				db.close();
			}
		});
	}));
