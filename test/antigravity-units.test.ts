import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdirSync, symlinkSync } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { AcpMediaWriter } from "../src/harnesses/acp-media.ts";
import {
	antigravitySource,
	readAntigravitySession,
} from "../src/harnesses/antigravity.ts";
import {
	childEditDirectory,
	namespacedChild,
	nativeChildEdits,
} from "../src/harnesses/antigravity-child-edits.ts";
import {
	antigravityChildOf,
	antigravityChildSupport,
	waitForAntigravityChild,
} from "../src/harnesses/antigravity-children.ts";
import { antigravitySession } from "../src/harnesses/antigravity-ident.ts";
import { restoreAntigravityReplayMedia } from "../src/harnesses/antigravity-replay-media.ts";
import {
	antigravitySummaries,
	savedAntigravitySummary,
} from "../src/harnesses/antigravity-status.ts";
import {
	acpImageDirectory,
	readAcpMedia,
} from "../src/transcripts/acp-images.ts";
import type { TranscriptEvent } from "../src/transcripts/types.ts";
import { PNG_BASE64 } from "./fixtures/acp-image-samples.ts";
import { withTempDir } from "./helpers.ts";
import { agentRecord } from "./subagent-fixtures.ts";

describe("antigravity units", () => {
	test("child edit receipts, presence lock over child DB & run status summaries", () =>
		withTempDir("pulsar-agy-units-", async (dir) => {
			const log = join(dir, "root.jsonl");
			const [root, a, b, call] = [
				randomUUID(),
				randomUUID(),
				randomUUID(),
				randomUUID(),
			];
			const native = (child: string): TranscriptEvent => ({
				id: `${child}#42`,
				ts: 0,
				text: "Edited file",
				kind: "tool_result",
				role: "tool",
				tool: { name: "edit_file", callId: call, isError: false },
			});
			const receipts = [a, b].map(
				(child) =>
					`${JSON.stringify({ ...native(child), sidechain: child, tool: { ...native(child).tool, callId: `${child}:${call}`, detail: { edits: [{ path: child, status: "modified" }] } } })}\n`,
			);
			await writeFile(log, receipts.join(""));
			const index = async (child: string, off: number, len: number) => {
				const folder = childEditDirectory(log, child);
				await mkdir(folder, { recursive: true });
				await writeFile(join(folder, call), `${off}:${len}`);
			};
			const size = receipts.map((v) => Buffer.byteLength(v));
			await index(a, 0, size[0]!);
			await index(b, size[0]!, size[1]!);
			const read = async (child: string, rec: TranscriptEvent) =>
				(
					await nativeChildEdits(
						{
							kind: "poll",
							fetch: async () => ({ events: [rec], cursor: null }),
						},
						log,
						root,
						child,
					).fetch(null)
				).events[0]?.tool?.detail?.edits?.[0]?.path;
			const orig = native(a);
			expect([
				await read(a, orig),
				orig.tool?.detail,
				await read(b, native(b)),
				await read(a, native(b)),
			]).toEqual([a, undefined, b, undefined]);
			expect(
				await read(a, { ...orig, tool: { ...orig.tool!, isError: true } }),
			).toBeUndefined();
			await index(a, size[0]!, size[1]!);
			expect(await read(a, orig)).toBeUndefined();
			await rm(acpImageDirectory(log), { recursive: true });
			expect(await read(b, native(b))).toBeUndefined();
			await rm(log);
			expect([
				await read(a, orig),
				namespacedChild(root, call),
				namespacedChild(root, `${root.toUpperCase()}:${call}`),
			]).toEqual([undefined, undefined, undefined]);

			const agRoot = "/home/test/.gemini/antigravity-cli";
			const [pId, cId] = [
				"11111111-1111-4111-8111-111111111111",
				"22222222-2222-4222-8222-222222222222",
			];
			const fds = `fcwd\nn/work\nf5\nn${agRoot}/presence/${pId}.lock\nf6\nn${agRoot}/conversations/${cId}.db`;
			expect(
				(await antigravitySession(fds, join(agRoot, "conversations")))
					.sessionId,
			).toBe(pId);
			expect(
				(
					await antigravitySession(
						`${fds}\nf9\nn${agRoot}/presence/${cId}.lock`,
						join(agRoot, "conversations"),
					)
				).sessionId,
			).toBeNull();

			const sumPath = join(dir, "conversation_summaries.db");
			expect(antigravitySummaries(sumPath, ["idle"]).size).toBe(0);
			const db = new DatabaseSync(sumPath);
			try {
				db.exec(
					"CREATE TABLE conversation_summaries(conversation_id TEXT PRIMARY KEY, status TEXT)",
				);
				const put = db.prepare(
					"INSERT INTO conversation_summaries VALUES (?, ?)",
				);
				for (const s of [
					"idle",
					"busy",
					"running",
					"canceling",
					"unspecified",
					"other",
				])
					put.run(s, `CASCADE_RUN_STATUS_${s.toUpperCase()}`);
				expect(
					Object.fromEntries(
						antigravitySummaries(sumPath, [
							"idle",
							"busy",
							"running",
							"canceling",
							"unspecified",
							"missing",
						]),
					),
				).toEqual({
					idle: { status: "idle" },
					busy: { status: "busy" },
					running: { status: "busy" },
					canceling: { status: "busy" },
					unspecified: { status: "unknown" },
				});
				db.exec(
					"ALTER TABLE conversation_summaries ADD COLUMN title TEXT; ALTER TABLE conversation_summaries ADD COLUMN not_fully_idle INTEGER; ALTER TABLE conversation_summaries ADD COLUMN workspace_uris TEXT",
				);
				db.exec(
					`UPDATE conversation_summaries SET title='Audit findings', not_fully_idle=1, workspace_uris='["file://localhost/tmp/work"]' WHERE conversation_id='idle'`,
				);
				expect(antigravitySummaries(sumPath, ["idle"]).get("idle")).toEqual({
					status: "busy",
					title: "Audit findings",
				});
				expect(
					savedAntigravitySummary(join(dir, "conversations"), "idle"),
				).toEqual({ cwd: "/tmp/work", name: "Audit findings" });
			} finally {
				db.close();
			}
		}));

	test("native Antigravity lists explicit descendants, waits for children & falls back to protobuf summary", () =>
		withTempDir("pulsar-agy-children-", async (base) => {
			const conversations = join(base, "conversations");
			mkdirSync(conversations);
			const [root, child, grandchild, unrelated] = [
				"11111111-1111-4111-8111-111111111111",
				"22222222-2222-4222-8222-222222222222",
				"33333333-3333-4333-8333-333333333333",
				"44444444-4444-4444-8444-444444444444",
			];
			const summary = new DatabaseSync(join(base, "conversation_summaries.db"));
			try {
				summary.exec(
					"CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, parent_conversation_id TEXT, title TEXT, agent_name TEXT, last_modified_time TEXT, status TEXT, not_fully_idle INTEGER, killed INTEGER)",
				);
				const insert = summary.prepare(
					"INSERT INTO conversation_summaries VALUES (?,?,?,?,?,?,?,?)",
				);
				const now = new Date().toISOString();
				for (const r of [
					[root, "", "Parent", "", now, "CASCADE_RUN_STATUS_IDLE", 0, 0],
					[
						child,
						root,
						"Review results",
						"Reviewer",
						now,
						"CASCADE_RUN_STATUS_IDLE",
						1,
						0,
					],
					[
						grandchild,
						child,
						"Parse changes",
						"",
						now,
						"CASCADE_RUN_STATUS_IDLE",
						0,
						1,
					],
					[
						unrelated,
						"",
						"Workspace task",
						"",
						now,
						"CASCADE_RUN_STATUS_RUNNING",
						0,
						0,
					],
					[
						"../escape",
						root,
						"Invalid",
						"",
						now,
						"CASCADE_RUN_STATUS_RUNNING",
						0,
						0,
					],
				])
					insert.run(...r);
				const childPath = join(conversations, `${child}.db`);
				const trajectory = new DatabaseSync(childPath);
				trajectory.exec("CREATE TABLE trajectory_meta(cascade_id TEXT)");
				trajectory.prepare("INSERT INTO trajectory_meta VALUES (?)").run(child);
				trajectory.close();
				symlinkSync(childPath, join(conversations, `${grandchild}.db`));

				const agent = agentRecord({ harness: "antigravity", sessionId: root });
				const support = antigravityChildSupport(
					() => conversations,
					async (id, file) =>
						(await readAntigravitySession(id, dirname(file)))
							? { source: antigravitySource(file, id), parse: () => [] }
							: null,
				);
				expect(await support.stamp!(agent)).toBeString();
				const children = await support.list(agent);
				expect(children).toMatchObject([
					{
						key: child,
						name: "Review results",
						agentType: "Reviewer",
						state: "running",
						parentKey: null,
						fileAvailable: true,
					},
					{
						key: grandchild,
						name: "Parse changes",
						state: "done",
						parentKey: child,
						fileAvailable: false,
					},
				]);
				expect(await support.transcript!(agent, children[0]!)).toMatchObject({
					source: { kind: "poll" },
				});
				expect(await support.transcript!(agent, children[1]!)).toBeNull();
				expect([
					antigravityChildOf(conversations, root, grandchild),
					antigravityChildOf(conversations, root, unrelated),
				]).toEqual([false, false]);

				const late = crypto.randomUUID();
				const wait = waitForAntigravityChild(
					root,
					late,
					AbortSignal.timeout(3000),
					conversations,
				);
				insert.run(
					late,
					child,
					"Late",
					"",
					now,
					"CASCADE_RUN_STATUS_RUNNING",
					0,
					0,
				);
				expect(await wait).toBeTrue();
				summary
					.prepare(
						"UPDATE conversation_summaries SET killed=1 WHERE conversation_id=?",
					)
					.run(child);
				expect(antigravityChildOf(conversations, root, late)).toBeFalse();

				summary.exec(
					"ALTER TABLE conversation_summaries ADD COLUMN raw_summary BLOB",
				);
				const bytes = (key: number, value: Buffer | string) => {
					const data = Buffer.from(value);
					return Buffer.concat([
						Buffer.from(
							key === 17 ? [138, 1, data.length] : [key * 8 + 2, data.length],
						),
						data,
					]);
				};
				const profile = Buffer.concat([
					bytes(1, "Reviewer"),
					bytes(2, "Database review"),
				]);
				const update = summary.prepare(
					"UPDATE conversation_summaries SET title='', raw_summary=? WHERE conversation_id=?",
				);
				update.run(bytes(17, bytes(8, profile)), child);
				expect((await support.list(agent))[0]?.name).toBe("Database review");
				update.run(Buffer.from([255]), child);
				expect((await support.list(agent))[0]?.name).toBe("Reviewer");
				expect([support.direct, support.interruptBySession]).toEqual([
					undefined,
					undefined,
				]);
			} finally {
				summary.close();
			}
		}));

	const replaySession = "22b28a6e-12da-4763-8fe2-9c2e289ef21e";
	const frame = (id: string, body = "Attached") =>
		`[human operator - Ada] ${body}\n— via Pulsar from phone · reply: respond ${id}`;
	const userEvt = (text: string) => ({ role: "user", kind: "text", text });

	test("replay media restores unique user envelopes and binary tool results in one lookup", () =>
		withTempDir("pulsar-agy-replay-", async (dir) => {
			const data = Buffer.from(PNG_BASE64, "base64");
			const path = join(dir, "root.jsonl");
			const saved = new AcpMediaWriter(path, "replay");
			const file = join(dir, "transcript.tmp");
			const [good, dup, mismatch, present, split] = [
				`m_ks${"a".repeat(32)}`,
				"m_bbbbbbbb",
				"m_cccccccc",
				"m_dddddddd",
				"m_eeeeeeee",
			];
			const prior = { digest: "provider-preview" };
			const lines = [
				userEvt(frame(good)),
				{ role: "assistant", kind: "text", text: frame("m_ffffffff") },
				userEvt(frame(dup)),
				{ role: "assistant", kind: "text", text: "Next" },
				userEvt(frame(dup, "different body")),
				{ role: "assistant", kind: "text", text: "Next" },
				userEvt(frame(mismatch)),
				{ role: "assistant", kind: "text", text: "Next" },
				{ ...userEvt(`${frame(present)}\n\n[image]\n\n`), acpImages: [prior] },
				{ role: "assistant", kind: "text", text: "Next" },
				userEvt(frame(split)),
				{ ...userEvt("[image]"), acpImages: [prior] },
				{ role: "assistant", kind: "text", text: "Next" },
				userEvt("plain repeated body"),
			].map((event, id) => ({ ...event, id: String(id) }));
			const raw = `${lines.map((e) => JSON.stringify(e)).join("\n")}\n`;
			await writeFile(file, raw);
			let calls = 0;
			const lookup = async (
				sid: string,
				ids: ReadonlySet<string>,
				directory?: string,
			) => {
				calls++;
				expect([sid, directory, [...ids]]).toEqual([
					replaySession,
					join(dir, ".gemini", "antigravity-cli", "conversations"),
					[good, mismatch],
				]);
				return new Map(
					[good, dup, mismatch, present, split].map((id) => [
						id,
						{
							text: frame(
								id,
								id === mismatch ? "other user's message" : "Attached",
							),
							images: [{ mediaType: "image/png" as const, data }],
						},
					]),
				);
			};
			await restoreAntigravityReplayMedia(
				replaySession,
				file,
				Buffer.byteLength(raw),
				1 << 20,
				saved,
				dir,
				lookup,
			);
			expect(calls).toBe(1);
			const rows = (await readFile(file, "utf8"))
				.trimEnd()
				.split("\n")
				.map((l) => JSON.parse(l));
			expect(rows.slice(1)).toEqual(lines.slice(1));
			expect(rows[0].text).toBe(frame(good));
			expect(rows[0].acpImages).toHaveLength(1);
			expect(await readAcpMedia(path, rows[0].acpImages[0])).toEqual(data);

			const overLimit = Array.from({ length: 257 }, (_, i) =>
				JSON.stringify(userEvt(frame(`m_${String(i).padStart(8, "0")}`))),
			).join("\n");
			await writeFile(file, overLimit);
			await restoreAntigravityReplayMedia(
				replaySession,
				file,
				Buffer.byteLength(overLimit),
				1 << 20,
				saved,
				dir,
				lookup,
			);
			expect([calls, await readFile(file, "utf8")]).toEqual([1, overLimit]);

			const text = "Showing binary file of type image/png";
			const ids = Array.from(
				{ length: 9 },
				(_, n) => `abcdef01-0000-4000-8000-${String(n).padStart(12, "0")}`,
			);
			const res = (i: number) => ({
				id: `acp:tool:${ids[i]}:result`,
				ts: 1,
				role: "tool",
				kind: "tool_result",
				text,
				tool: {
					name: "read_file",
					callId: ids[i]!,
					isError: false,
					truncated: false,
				},
			});
			const tRows = [
				res(0),
				res(1),
				{ ...res(2), text: "previous" },
				res(2),
				res(3),
				res(3),
				{ ...res(4), text: `${text}extra` },
				{ ...res(5), tool: { ...res(5).tool, isError: true } },
				{ ...res(6), acpImages: [{ digest: "provider" }] },
				res(7),
				{ ...res(8), text: "" },
			];
			const stage = join(dir, "stage");
			const tRaw = `${tRows.map((row) => JSON.stringify(row)).join("\n")}\n`;
			await writeFile(stage, tRaw);
			let toolCalls = 0;
			await restoreAntigravityReplayMedia(
				replaySession,
				stage,
				Buffer.byteLength(tRaw),
				1 << 20,
				saved,
				dir,
				undefined,
				async (sid, requested, db) => {
					toolCalls++;
					expect([sid, db, [...requested]]).toEqual([
						replaySession,
						join(dir, ".gemini", "antigravity-cli", "conversations"),
						[ids[0]!, ids[1]!, ids[7]!, ids[8]!],
					]);
					return new Map(
						[...requested].map((id) => [
							id,
							{
								name: id === ids[1] ? "another_tool" : "read_file",
								output: `Created At: 2026-11-29T20:37:03-07:00\nCompleted At: 2026-11-29T20:37:03-07:00\n${id === ids[7] ? "other" : text}`,
								media: [{ data, mediaType: "image/png" as const }],
							},
						]),
					);
				},
			);
			expect(toolCalls).toBe(1);
			const recovered = (await readFile(stage, "utf8"))
				.trimEnd()
				.split("\n")
				.map((l) => JSON.parse(l));
			expect(recovered.slice(1, -1)).toEqual(tRows.slice(1, -1));
			expect(recovered.at(-1).text).toBe("");
			expect(recovered.at(-1).acpImages).toEqual(recovered[0].acpImages);
			const { acpImages, ...event } = recovered[0];
			expect(event).toEqual(tRows[0]);
			expect(await readAcpMedia(path, acpImages[0])).toEqual(data);
		}));
});
