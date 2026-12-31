import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { driverFor } from "../src/harnesses/index.ts";
import { withEnv, withTempDir } from "./helpers.ts";

const id = "99112233-0000-4000-8111-123456789abc";
const other = "99112233-0000-4000-8111-123456789def";
const write = (file: string, ...rows: unknown[]) => {
	mkdirSync(dirname(file), { recursive: true });
	writeFileSync(file, `${rows.map((r) => JSON.stringify(r)).join("\n")}\n`);
};

test("nativeResume verifies session ids, parent ancestry, and directories across Claude, Codex, Pi, OMP, and OpenCode", () =>
	withTempDir("pulsar-native-resume-", async (root) => {
		const cwd = join(root, "project");
		mkdirSync(cwd);
		await withEnv(
			{
				CLAUDE_CONFIG_DIR: join(root, "claude"),
				CODEX_HOME: join(root, "codex"),
				XDG_DATA_HOME: join(root, "xdg"),
				PI_CODING_AGENT_DIR: join(root, "agent"),
			},
			async () => {
				const claude = driverFor("claude")!;
				const claudeFile = join(
					root,
					"claude/projects/-project",
					`${id}.jsonl`,
				);
				write(claudeFile, { sessionId: other, cwd });
				expect(await claude.readSession!(id)).toBeNull();
				write(
					claudeFile,
					{ type: "mode", sessionId: id },
					{ type: "user", sessionId: id, cwd },
				);
				const cSaved = await claude.readSession!(id);
				expect([cSaved?.cwd, claude.nativeResume!.args(id, cSaved!)]).toEqual([
					cwd,
					["claude", "--resume", id],
				]);

				const codex = driverFor("codex")!;
				const codexFile = join(
					root,
					"codex/sessions/2019/01/01",
					`rollout-2019-01-01-${id}.jsonl`,
				);
				write(codexFile, { type: "session_meta", payload: { id, cwd } });
				const cdb = new DatabaseSync(join(root, "codex/state_5.sqlite"));
				cdb.exec(
					"CREATE TABLE threads(id TEXT, rollout_path TEXT, archived INTEGER)",
				);
				cdb.prepare("INSERT INTO threads VALUES(?,?,0)").run(id, codexFile);
				cdb.close();
				const xSaved = await codex.readSession!(id);
				expect([xSaved?.cwd, codex.nativeResume!.args(id, xSaved!)]).toEqual([
					cwd,
					["codex", "resume", id],
				]);
				expect(
					await codex.transcript!.locate({
						harness: "codex",
						sessionId: id,
						cwd,
						pid: null,
					}),
				).toMatchObject({ path: codexFile });
				write(codexFile, {
					type: "session_meta",
					payload: {
						id,
						cwd,
						source: { subagent: { thread_spawn: { parent_thread_id: other } } },
					},
				});
				expect(await codex.readSession!(id)).toBeNull();

				for (const harness of ["pi", "omp"]) {
					const d = driverFor(harness)!;
					const f = join(
						root,
						"agent/sessions/-project",
						`2026-11-26_${id}.jsonl`,
					);
					const title =
						harness === "omp"
							? [{ type: "title", title: "A saved conversation" }]
							: [];
					write(f, ...title, { type: "session", id: other, cwd });
					expect(await d.readSession!(id)).toBeNull();
					write(f, ...title, { type: "session", id, cwd });
					const saved = await d.readSession!(id);
					expect([
						saved?.cwd,
						d.nativeResume!.args(id, saved!),
						await d.readSession!(id.slice(0, 8)),
					]).toEqual([cwd, [harness, "--session", f], null]);
				}

				const oc = driverFor("opencode")!;
				const key = "ses_Aa123";
				mkdirSync(join(root, "xdg/opencode"), { recursive: true });
				const odb = new DatabaseSync(join(root, "xdg/opencode/opencode.db"));
				try {
					odb.exec(
						"CREATE TABLE session_v2(id TEXT, directory TEXT, time_updated INTEGER, parent_id TEXT)",
					);
					odb
						.prepare("INSERT INTO session_v2 VALUES(?,?,100,NULL)")
						.run(key, cwd);
					odb
						.prepare("INSERT INTO session_v2 VALUES(?,?,200,?)")
						.run("ses_child", cwd, key);
					const oSaved = await oc.readSession!(key);
					expect([
						oSaved?.cwd,
						oc.nativeResume!.args(key, oSaved!),
						await oc.readSession!("ses_child"),
					]).toEqual([cwd, ["opencode", "--session", key], null]);
				} finally {
					odb.close();
				}
			},
		);
	}));

test("Codex writer changes preserve only the inherited prefix and never register the writer as a thread", () =>
	withTempDir("pulsar-writer-", async (root) =>
		withEnv({ CODEX_HOME: root }, async () => {
			const dir = join(root, "sessions/2026/12/11");
			const first = join(dir, `rollout-01-${id}.jsonl`);
			const live = join(dir, `rollout-02-${id}_${other}.jsonl`);
			const message = (text: string) => ({
				type: "response_item",
				payload: {
					type: "message",
					role: "user",
					content: [{ type: "input_text", text }],
				},
			});
			const before = message("before");
			const end = Buffer.byteLength(JSON.stringify(before)) + 1;
			write(first, before, message("discarded"));
			write(
				live,
				{
					type: "session_meta",
					payload: {
						id,
						history_base: { thread_id: id, end_byte_offset: end },
					},
				},
				message("current"),
			);
			const db = new DatabaseSync(join(root, "state_5.sqlite"));
			db.exec(
				"CREATE TABLE threads(id TEXT, rollout_path TEXT, archived INTEGER)",
			);
			db.prepare("INSERT INTO threads VALUES(?,?,0)").run(id, live);
			db.close();
			const { codexRolloutAsync } = await import("../src/harnesses/codex.ts");
			expect(await codexRolloutAsync(other)).toBeNull();
			const transcript = driverFor("codex")!.transcript!;
			const source = await transcript.locate({
				harness: "codex",
				sessionId: id,
				cwd: root,
				pid: null,
			});
			expect(source).toMatchObject({ path: live });
			const { TranscriptTailer } = await import("../src/transcripts/tailer.ts");
			const tailer = new TranscriptTailer({
				resolve: () => ({ source: source!, parse: transcript.parse! }),
			});
			const page = await tailer.read(id);
			expect(page?.events.map((x) => x.text)).toEqual(["current"]);
			expect(
				(await tailer.read(id, page!.cursor))?.events.map((x) => x.text),
			).toEqual(["before"]);
			expect(tailer.read(id, `base:${end + 1}`)).rejects.toThrow();
		}),
	));

test("Codex shows older messages when a thread continues on a later day", () =>
	withTempDir("pulsar-writer-", async (root) =>
		withEnv({ CODEX_HOME: root }, async () => {
			const started = new Date(2026, 11, 11, 23, 50);
			const time = started.getTime().toString(16).padStart(12, "0");
			const thread = `${time.slice(0, 8)}-${time.slice(8)}-7000-8000-000000000001`;
			const row = (text: string) => ({
				type: "response_item",
				payload: {
					type: "message",
					role: "user",
					content: [{ type: "input_text", text }],
				},
			});
			const before = row("before");
			const end = Buffer.byteLength(JSON.stringify(before)) + 1;
			const day = (n: string) => join(root, "sessions/2026/12", n);
			write(join(day("11"), `rollout-01-${thread}.jsonl`), before);
			const live = join(day("14"), `rollout-02-${thread}_${other}.jsonl`);
			write(
				live,
				{
					type: "session_meta",
					payload: {
						id: thread,
						history_base: { thread_id: thread, end_byte_offset: end },
					},
				},
				row("current"),
			);
			const db = new DatabaseSync(join(root, "state_5.sqlite"));
			db.exec(
				"CREATE TABLE threads(id TEXT, rollout_path TEXT, archived INTEGER)",
			);
			db.prepare("INSERT INTO threads VALUES(?,?,0)").run(thread, live);
			db.close();
			const transcript = driverFor("codex")!.transcript!;
			const source = await transcript.locate({
				harness: "codex",
				sessionId: thread,
				cwd: root,
				pid: null,
			});
			expect(source).toMatchObject({ path: live });
			const { TranscriptTailer } = await import("../src/transcripts/tailer.ts");
			const tailer = new TranscriptTailer({
				resolve: () => ({ source: source!, parse: transcript.parse! }),
			});
			const page = await tailer.read(thread);
			expect(page?.events.map((x) => x.text)).toEqual(["current"]);
			expect(page?.cursor).toEqual(expect.stringMatching(/\S/));
			expect(
				(await tailer.read(thread, page!.cursor))?.events.map((x) => x.text),
			).toEqual(["before"]);
		}),
	));
