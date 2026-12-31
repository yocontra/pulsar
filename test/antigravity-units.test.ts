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
import { restoreAntigravityReplayMedia } from "../src/harnesses/antigravity-replay-media.ts";
import {
	antigravitySummaries,
	polledAntigravitySummaries,
	savedAntigravitySummary,
} from "../src/harnesses/antigravity-status.ts";
import { sameProcessBirth } from "../src/harnesses/antigravity-wake.ts";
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
				text: "Edited",
				kind: "tool_result",
				role: "tool",
				tool: { name: "edit_file", callId: call, isError: false },
			});
			const receipts = [a, b].map(
				(child) =>
					`${JSON.stringify({ ...native(child), sidechain: child, tool: { ...native(child).tool, callId: `${child}:${call}`, detail: { edits: [{ path: child, status: "modified" }] } } })}\n`,
			);
			await writeFile(log, receipts.join(""));
			const size = receipts.map((v) => Buffer.byteLength(v));
			for (const [i, child] of [a, b].entries()) {
				const folder = childEditDirectory(log, child);
				await mkdir(folder, { recursive: true });
				await writeFile(
					join(folder, call),
					`${i === 0 ? 0 : size[0]!}:${size[i]!}`,
				);
			}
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
				await read(a, { ...orig, tool: { ...orig.tool!, isError: true } }),
			]).toEqual([a, undefined, b, undefined, undefined]);
			await rm(acpImageDirectory(log), { recursive: true });
			expect([await read(b, native(b)), namespacedChild(root, call)]).toEqual([
				undefined,
				undefined,
			]);

			const sumPath = join(dir, "conversation_summaries.db");
			const db = new DatabaseSync(sumPath);
			try {
				db.exec(
					"CREATE TABLE conversation_summaries(conversation_id TEXT PRIMARY KEY, status TEXT, title TEXT, not_fully_idle INTEGER, workspace_uris TEXT)",
				);
				const put = db.prepare(
					"INSERT INTO conversation_summaries VALUES (?, ?, '', 0, '[]')",
				);
				for (const s of ["idle", "busy", "unspecified"])
					put.run(s, `CASCADE_RUN_STATUS_${s.toUpperCase()}`);
				expect(
					Object.fromEntries(
						antigravitySummaries(sumPath, [
							"idle",
							"busy",
							"unspecified",
							"missing",
						]),
					),
				).toEqual({
					idle: { status: "idle" },
					busy: { status: "busy" },
					unspecified: { status: "unknown" },
				});
				db.exec(
					"UPDATE conversation_summaries SET title='Audit findings', not_fully_idle=1, workspace_uris='[\"file://localhost/tmp/work\"]' WHERE conversation_id='idle'",
				);
				expect([
					antigravitySummaries(sumPath, ["idle"]).get("idle"),
					savedAntigravitySummary(join(dir, "conversations"), "idle"),
				]).toEqual([
					{ status: "busy", title: "Audit findings" },
					{ cwd: "/tmp/work", name: "Audit findings" },
				]);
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
				const now = new Date().toISOString(),
					I = "CASCADE_RUN_STATUS_IDLE",
					R = "CASCADE_RUN_STATUS_RUNNING";
				for (const r of [
					[root, "", "Parent", "", now, I, 0, 0],
					[child, root, "Review results", "Reviewer", now, I, 1, 0],
					[grandchild, child, "Parse changes", "", now, I, 0, 1],
					[unrelated, "", "Workspace task", "", now, R, 0, 0],
					["../escape", root, "Invalid", "", now, R, 0, 0],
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
				const children = await support.list(agent);
				expect([
					await support.stamp!(agent),
					children,
					await support.transcript!(agent, children[0]!),
					await support.transcript!(agent, children[1]!),
					antigravityChildOf(conversations, root, grandchild),
					antigravityChildOf(conversations, root, unrelated),
				]).toMatchObject([
					expect.any(String),
					[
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
					],
					{ source: { kind: "poll" } },
					null,
					false,
					false,
				]);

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
				// More children than the list can hold. The new ones must stay.
				const pad = (n: number, kind: number) =>
					`${String(n).padStart(8, "0")}-0000-4000-8000-00000000000${kind}`;
				// One transaction: each insert alone is one disk sync.
				summary.exec("BEGIN");
				for (let n = 0; n < 210; n++)
					insert.run(pad(n, 1), root, "Old", "", "2020-01-01", I, 0, 0);
				summary.exec("COMMIT");
				const newest = pad(0, 2);
				insert.run(newest, root, "Newest", "", "2999-01-01", R, 0, 0);
				const many = await support.list(agent);
				expect(many.length).toBeLessThanOrEqual(200);
				expect(many.map((c) => c.sessionId)).toContain(newest);
				expect([
					antigravityChildOf(conversations, root, newest),
					antigravityChildOf(conversations, root, pad(209, 1)),
					antigravityChildOf(conversations, root, unrelated),
				]).toEqual([true, true, false]);
				summary.exec(
					"DELETE FROM conversation_summaries WHERE conversation_id LIKE '%-0000-4000-8000-%'",
				);

				summary.exec(
					"ALTER TABLE conversation_summaries ADD COLUMN raw_summary BLOB",
				);
				const bytes = (key: number, value: Buffer | string) => {
					const d = Buffer.from(value);
					return Buffer.concat([
						Buffer.from(
							key === 17 ? [138, 1, d.length] : [key * 8 + 2, d.length],
						),
						d,
					]);
				};
				const update = summary.prepare(
					"UPDATE conversation_summaries SET title='', raw_summary=? WHERE conversation_id=?",
				);
				update.run(
					bytes(
						17,
						bytes(
							8,
							Buffer.concat([
								bytes(1, "Reviewer"),
								bytes(2, "Database review"),
							]),
						),
					),
					child,
				);
				expect((await support.list(agent))[0]?.name).toBe("Database review");
				update.run(Buffer.from([255]), child);
				expect((await support.list(agent))[0]?.name).toBe("Reviewer");
			} finally {
				summary.close();
			}
		}));

	test("replay media restores unique user envelopes and binary tool results in one lookup", () =>
		withTempDir("pulsar-agy-replay-", async (dir) => {
			const replaySession = "22b28a6e-12da-4763-8fe2-9c2e289ef21e";
			const frame = (id: string, body = "Attached") =>
				`[human operator - Ada] ${body}\n— via Pulsar from phone · reply: respond ${id}`;
			const userEvt = (text: string) => ({ role: "user", kind: "text", text });
			const data = Buffer.from(PNG_BASE64, "base64");
			const path = join(dir, "root.jsonl");
			const saved = new AcpMediaWriter(path, "replay");
			const file = join(dir, "transcript.tmp");
			const [good, dup, mismatch, present] = [
				`m_ks${"a".repeat(32)}`,
				"m_bbbbbbbb",
				"m_cccccccc",
				"m_dddddddd",
			];
			const lines = [
				userEvt(frame(good)),
				{ role: "assistant", kind: "text", text: frame("m_ffffffff") },
				userEvt(frame(dup)),
				userEvt(frame(dup, "different body")),
				userEvt(frame(mismatch)),
				{ role: "assistant", kind: "text", text: "Next" },
				{
					...userEvt(`${frame(present)}\n\n[image]\n\n`),
					acpImages: [{ digest: "provider-preview" }],
				},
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
					[good, dup, mismatch, present].map((id) => [
						id,
						{
							text: frame(id, id === mismatch ? "other" : "Attached"),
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
			const rows = (await readFile(file, "utf8"))
				.trimEnd()
				.split("\n")
				.map((l) => JSON.parse(l));
			expect([calls, rows.slice(1), rows[0].acpImages.length]).toEqual([
				1,
				lines.slice(1),
				1,
			]);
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
			expect(calls).toBe(1);

			const text = "Showing binary file of type image/png";
			const ids = [0, 1, 2].map(
				(n) => `abcdef01-0000-4000-8000-${String(n).padStart(12, "0")}`,
			);
			const res = (i: number, isError = false, t = text) => ({
				id: `acp:tool:${ids[i]}:result`,
				ts: 1,
				role: "tool",
				kind: "tool_result",
				text: t,
				tool: { name: "read_file", callId: ids[i]!, isError, truncated: false },
			});
			const tRows = [res(0), res(1, true), res(2, false, "")];
			const stage = join(dir, "stage");
			const tRaw = `${tRows.map((row) => JSON.stringify(row)).join("\n")}\n`;
			await writeFile(stage, tRaw);
			await restoreAntigravityReplayMedia(
				replaySession,
				stage,
				Buffer.byteLength(tRaw),
				1 << 20,
				saved,
				dir,
				undefined,
				async (_s, requested) => {
					expect([...requested]).toEqual([ids[0]!, ids[2]!]);
					return new Map(
						[...requested].map((id) => [
							id,
							{
								name: "read_file",
								output: `Created At: 2026-11-29T20:37:03-07:00\n${text}`,
								media: [{ data, mediaType: "image/png" as const }],
							},
						]),
					);
				},
			);
			const recovered = (await readFile(stage, "utf8"))
				.trimEnd()
				.split("\n")
				.map((l) => JSON.parse(l));
			expect([recovered[1], recovered[2].acpImages]).toEqual([
				tRows[1],
				recovered[0].acpImages,
			]);
		}));

	test("sameProcessBirth tolerates small macOS lstart drift and rejects larger diffs", () => {
		expect([
			sameProcessBirth("Sat Dec 12 09:58:49 2026", "Sat Dec 12 09:58:49 2026"),
			sameProcessBirth("Sat Dec 12 09:58:49 2026", "Sat Dec 12 09:58:50 2026"),
			sameProcessBirth("Sat Dec 12 09:58:49 2026", "Sat Dec 12 09:58:46 2026"),
			sameProcessBirth("Sat Dec 12 09:58:49 2026", "Sat Dec 12 09:59:00 2026"),
			sameProcessBirth("2026-12-12T09:58:49.100Z", "2026-12-12T09:58:51.000Z"),
			sameProcessBirth("invalid", "also-invalid"),
		]).toEqual([true, true, true, false, true, false]);
	});

	test("polledAntigravitySummaries caches unchanged db/wal stamps and refreshes on write", () =>
		withTempDir("pulsar-agy-summary-cache-", async (dir) => {
			const dbPath = join(dir, "conversation_summaries.db");
			const id = randomUUID();
			const db = new DatabaseSync(dbPath);
			db.exec(
				"CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, status TEXT, title TEXT, not_fully_idle INTEGER, workspace_uris TEXT)",
			);
			db.prepare(
				"INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?)",
			).run(
				id,
				"CASCADE_RUN_STATUS_IDLE",
				"First Title",
				0,
				JSON.stringify([`file://${dir}`]),
			);
			db.close();

			const first = await polledAntigravitySummaries(dbPath, [id]);
			expect(first.get(id)).toEqual({
				status: "idle",
				title: "First Title",
				cwd: dir,
			});

			const second = await polledAntigravitySummaries(dbPath, [id]);
			expect(second.get(id)).toEqual({
				status: "idle",
				title: "First Title",
				cwd: dir,
			});

			// Modify the DB with a different size/mtime and verify cache invalidates.
			await new Promise((r) => setTimeout(r, 20));
			const db2 = new DatabaseSync(dbPath);
			db2
				.prepare(
					"UPDATE conversation_summaries SET status = ?, title = ? WHERE conversation_id = ?",
				)
				.run("CASCADE_RUN_STATUS_RUNNING", "Updated Title Now Running", id);
			db2.close();

			const third = await polledAntigravitySummaries(dbPath, [id]);
			expect(third.get(id)).toEqual({
				status: "busy",
				title: "Updated Title Now Running",
				cwd: dir,
			});

			// Missing ID is also cached safely without error.
			const missing = randomUUID();
			const withMissing = await polledAntigravitySummaries(dbPath, [
				id,
				missing,
			]);
			expect(withMissing.has(missing)).toBe(false);
			expect(withMissing.get(id)?.title).toBe("Updated Title Now Running");

			// An idle run with background work is busy, but no turn is active.
			await new Promise((r) => setTimeout(r, 20));
			const db3 = new DatabaseSync(dbPath);
			db3
				.prepare(
					"UPDATE conversation_summaries SET status = ?, title = ?, not_fully_idle = 1 WHERE conversation_id = ?",
				)
				.run("CASCADE_RUN_STATUS_IDLE", "Waits for a background task", id);
			db3.close();
			expect(
				(await polledAntigravitySummaries(dbPath, [id])).get(id),
			).toMatchObject({ status: "busy", betweenTurns: true });
		}));
});
