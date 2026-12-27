import { describe, expect, test } from "bun:test";
import { mkdir, rm, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
	antigravityModel,
	antigravityUsage,
} from "../src/harnesses/antigravity-usage.ts";
import { Store } from "../src/store.ts";
import type { Agent } from "../src/types.ts";
import { scanGooseUsage } from "../src/usage/goose.ts";
import { cleanAgentUsage, cleanLocalUsage, Usage } from "../src/usage/index.ts";
import {
	pbField as field,
	pbNum as num,
	varint,
} from "./antigravity-harness.ts";
import { withTempDir } from "./helpers.ts";
import { agentRecord } from "./subagent-fixtures.ts";
import { rootsIn } from "./usage-fixtures.ts";

describe("harness usage scanners", () => {
	test("Qwen ledger counts each response once across sessions", () =>
		withTempDir("pulsar-qwen-usage-", async (root) => {
			const store = new Store(":memory:");
			const [first, second] = [crypto.randomUUID(), crypto.randomUUID()];
			const row = (over: Record<string, unknown>) =>
				JSON.stringify({
					schemaVersion: 1,
					id: crypto.randomUUID(),
					executionId: crypto.randomUUID(),
					sessionId: first,
					model: "gpt-4o",
					authType: "openai",
					timestamp: new Date().toISOString(),
					inputTokens: 23,
					cachedTokens: 5,
					outputTokens: 4,
					thoughtsTokens: 2,
					totalTokens: 27,
					...over,
				});
			try {
				const usage = new Usage(store, {
					roots: () => ({ ...rootsIn(root), qwenUsage: root }),
				});
				const ag = (sessionId: string) =>
					agentRecord({ id: `qwen:${sessionId}`, sessionId, harness: "qwen" });
				await writeFile(
					join(root, "token-usage-2026-11.jsonl"),
					`${row({})}\n${row({ sessionId: second })}\n${row({ model: "claude-sonnet", authType: "anthropic", totalTokens: 29 })}\n`,
				);
				await usage.scanner.scan();
				expect((await usage.localAgent(ag(first))).tokens).toMatchObject({
					input: 18,
					inputUnspecified: 18,
					output: 10,
					cacheRead: 10,
					records: 2,
				});
				expect(
					(await usage.localAgent(ag(second))).models.map((r) => r.model),
				).toEqual(["gpt-4o"]);
			} finally {
				store.close();
			}
		}));

	test("Goose per-response ledger preserves totals, model & unknown cache split", () =>
		withTempDir("pulsar-goose-usage-", async (root) => {
			const [path, source, store, now] = [
				join(root, "goose.db"),
				new DatabaseSync(join(root, "goose.db")),
				new Store(":memory:"),
				Math.floor(Date.now() / 1000),
			];
			try {
				source.exec(
					"CREATE TABLE sessions (id TEXT PRIMARY KEY, working_dir TEXT); INSERT INTO sessions VALUES ('20261130_1','/work'),('20261130_2','/work'); CREATE TABLE usage_ledger (id INTEGER PRIMARY KEY AUTOINCREMENT,session_id TEXT,created_timestamp INTEGER,model TEXT,input_tokens INTEGER,output_tokens INTEGER,total_tokens INTEGER,cache_read_tokens INTEGER,cache_write_tokens INTEGER,cost_source TEXT);",
				);
				const add = source.prepare(
					"INSERT INTO usage_ledger (session_id,created_timestamp,model,input_tokens,output_tokens,total_tokens,cache_read_tokens,cache_write_tokens,cost_source) VALUES (?,?,?,?,?,?,?,?,?)",
				);
				add.run("20261130_1", now, "gpt-4o", 23, 4, 27, 5, null, "estimated");
				add.run(
					"20261130_1",
					now,
					"gpt-4o-mini",
					35,
					8,
					43,
					null,
					0,
					"estimated",
				);
				add.run(
					"20261130_1",
					now,
					null,
					900,
					0,
					900,
					null,
					null,
					"carried_forward",
				);
				add.run("20261130_2", now, "gpt-4o-mini", 10, 5, 15, 3, 2, null);
				expect([
					await scanGooseUsage(store, path, (now - 1) * 1000),
					await scanGooseUsage(store, path, (now - 1) * 1000),
				]).toEqual([3, 0]);
				const usage = new Usage(store);
				const id = "goose:20261130_1";
				const own = cleanAgentUsage(
					await usage.localAgent(
						agentRecord({
							id,
							sessionId: "20261130_1",
							harness: "goose",
							meta: { acp: "1" },
						}),
					),
				);
				expect(own.tokens).toMatchObject({
					input: 0,
					inputUnspecified: 53,
					output: 12,
					cacheRead: 5,
					records: 2,
				});
				expect(usage.priceAgent(id, own).cost).toBeNull();
				expect(cleanLocalUsage(usage.local("24h", 0))!.rows).toHaveLength(2);
			} finally {
				source.close();
				store.close();
			}
		}));

	test("Kimi counts committed main & child steps once across parent and machine totals", () =>
		withTempDir("pulsar-kimi-usage-", async (root) => {
			const [store, now, sessionId] = [
				new Store(":memory:"),
				Date.now(),
				`session_${crypto.randomUUID()}`,
			];
			const wire = (agentId: string, model: string, output: number) => {
				const usage = {
					inputOther: 3,
					inputCacheRead: 2,
					inputCacheCreation: 1,
					output,
				};
				const uuid = crypto.randomUUID();
				return [
					{
						type: "context.append_loop_event",
						event: { type: "step.begin", uuid },
					},
					{ type: "usage.record", model, usage, usageScope: "turn" },
					{
						type: "context.append_loop_event",
						event: { type: "step.end", uuid, usage },
					},
				]
					.map((r) => `${JSON.stringify({ agentId, time: now, ...r })}\n`)
					.join("");
			};
			const dir = join(root, "wd_fixture", sessionId);
			const agDir = join(dir, "agents");
			const state: Record<string, unknown> = {
				main: { type: "main", homedir: join(agDir, "main") },
				"agent-0": {
					type: "sub",
					parentAgentId: "main",
					homedir: join(agDir, "agent-0"),
				},
				"agent-2": {
					type: "sub",
					parentAgentId: "missing",
					homedir: join(agDir, "agent-2"),
				},
			};
			for (const k of Object.keys(state))
				await mkdir(join(agDir, k), { recursive: true });
			await writeFile(
				join(dir, "state.json"),
				JSON.stringify({ id: sessionId, agents: state }),
			);
			const childW = wire("agent-0", "first", 13);
			await writeFile(
				join(agDir, "main", "wire.jsonl"),
				wire("main", "parent", 4) +
					`${JSON.stringify({ type: "subagent.completed", subagentId: "agent-0", usage: { inputOther: 3, output: 13 }, time: now })}\n`,
			);
			await writeFile(
				join(agDir, "agent-0", "wire.jsonl"),
				childW + childW + wire("main", "wrong", 100),
			);
			await writeFile(
				join(agDir, "agent-2", "wire.jsonl"),
				wire("agent-2", "unowned", 123),
			);
			try {
				const fam = new Usage(store, {
					roots: () => ({ ...rootsIn(root), kimiSessions: root }),
				});
				await fam.scanner.scan();
				const ag = (id: string) =>
					agentRecord({ harness: "kimi", sessionId: id });
				expect((await fam.localAgent(ag(sessionId))).tokens).toMatchObject({
					input: 6,
					output: 17,
					cacheRead: 4,
					cacheWriteUnspecified: 2,
					records: 2,
				});
				expect(
					(await fam.localAgent(ag(`${sessionId}/sub:agent-0`))).tokens,
				).toMatchObject({ records: 1, output: 13 });
			} finally {
				store.close();
			}
		}));

	test("native Antigravity prices generations, WAL appends & clones without rebilling", () =>
		withTempDir("pulsar-native-usage-", async (root) => {
			const session = "11111111-1111-4111-8111-111111111111";
			const [db, store] = [
				new DatabaseSync(join(root, `${session}.db`)),
				new Store(join(root, "pulsar.db")),
			];
			try {
				db.exec(
					"PRAGMA journal_mode=WAL; CREATE TABLE gen_metadata(idx INTEGER PRIMARY KEY,data BLOB); CREATE TABLE steps(idx INTEGER PRIMARY KEY,metadata BLOB); CREATE TABLE trajectory_meta(cascade_id TEXT)",
				);
				db.prepare("INSERT INTO trajectory_meta VALUES(?)").run(session);
				const now = Date.now();
				const add = (idx: number, model: string, id: string) => {
					const u = [
						...num(2, 1_000_000),
						...num(3, 10),
						...num(5, 30),
						...num(9, 4),
						...num(10, 6),
						...field(7, id),
					];
					const meta = [
						...field(4, u),
						...field(9, field(10, [...num(1, 1200), ...num(4, 512000)])),
						...field(19, model),
					];
					db.prepare("INSERT OR REPLACE INTO gen_metadata VALUES(?,?)").run(
						idx,
						Uint8Array.from([
							...field(2, varint(130 + idx)),
							...field(3, "p".repeat(1000)),
							...field(1, meta),
						]),
					);
					db.prepare("INSERT OR REPLACE INTO steps VALUES(?,?)").run(
						130 + idx,
						Uint8Array.from(field(1, num(1, Math.floor(now / 1000)))),
					);
				};
				const usage = new Usage(store, {
					roots: () => ({ ...rootsIn(root), antigravity: root }),
				});
				const agent = {
					harness: "antigravity",
					sessionId: session,
					meta: {},
				} as Agent;
				add(0, "gemini-4-hydrogen-tiered-high", "one");
				await usage.scanner.scan(now);
				expect((await usage.localAgent(agent)).model).toBe("gemini-4-hydrogen");
				add(1, "gemini-4-neon", "two");
				add(2, "gemini-4-neon", "two");
				await usage.scanner.scan(now);
				const report = await usage.localAgent(agent);
				expect(report.tokens).toMatchObject({
					input: 2_000_000,
					cacheRead: 60,
					output: 20,
					records: 2,
				});
				expect([report.context, antigravityModel(session, root)]).toEqual([
					{ used: 1200, window: 512000 },
					"gemini-4-neon",
				]);
				expect(usage.priceAgent(session, report).cost).toBeCloseTo(
					4.50023175,
					7,
				);

				const other = "22222222-2222-4222-8222-222222222222";
				const clonePath = join(root, `${other}.db`);
				db.prepare("VACUUM INTO ?").run(clonePath);
				const clone = new DatabaseSync(clonePath);
				try {
					clone.prepare("UPDATE trajectory_meta SET cascade_id=?").run(other);
				} finally {
					clone.close();
				}
				await usage.scanner.scan(now);
				expect(
					(await usage.localAgent({ ...agent, sessionId: other })).tokens
						.records,
				).toBe(0);
			} finally {
				db.close();
				store.close();
			}
		}));

	test("native Antigravity rescans write only the responses that changed", () =>
		withTempDir("pulsar-native-writes-", async (root) => {
			const session = "33333333-3333-4333-8333-333333333333";
			const [db, store] = [
				new DatabaseSync(join(root, `${session}.db`)),
				new Store(join(root, "pulsar.db")),
			];
			try {
				db.exec(
					"PRAGMA journal_mode=WAL; CREATE TABLE gen_metadata(idx INTEGER PRIMARY KEY,data BLOB); CREATE TABLE steps(idx INTEGER PRIMARY KEY,metadata BLOB); CREATE TABLE trajectory_meta(cascade_id TEXT)",
				);
				db.prepare("INSERT INTO trajectory_meta VALUES(?)").run(session);
				const now = Date.now();
				const add = (idx: number, id: string, input = 100) => {
					const u = [
						...num(2, input),
						...num(9, 4),
						...num(10, 6),
						...field(7, id),
					];
					const meta = [...field(4, u), ...field(19, "gemini-4-neon")];
					db.prepare("INSERT OR REPLACE INTO gen_metadata VALUES(?,?)").run(
						idx,
						Uint8Array.from([
							...field(2, varint(130 + idx)),
							...field(1, meta),
						]),
					);
					db.prepare("INSERT OR REPLACE INTO steps VALUES(?,?)").run(
						130 + idx,
						Uint8Array.from(field(1, num(1, Math.floor(now / 1000)))),
					);
				};
				store.db.exec(`CREATE TEMP TABLE writes(op TEXT);
					CREATE TEMP TRIGGER w_ins AFTER INSERT ON usage_native_responses BEGIN INSERT INTO writes VALUES('insert'); END;
					CREATE TEMP TRIGGER w_upd AFTER UPDATE ON usage_native_responses BEGIN INSERT INTO writes VALUES('update'); END;
					CREATE TEMP TRIGGER w_del AFTER DELETE ON usage_native_responses BEGIN INSERT INTO writes VALUES('delete'); END;`);
				const writes = () => {
					const n = store.db
						.prepare("SELECT op, count(*) AS n FROM writes GROUP BY op")
						.all() as { op: string; n: number }[];
					store.db.exec("DELETE FROM writes");
					return Object.fromEntries(n.map((r) => [r.op, Number(r.n)]));
				};
				const usage = new Usage(store, {
					roots: () => ({ ...rootsIn(root), antigravity: root }),
				});
				const agent = {
					harness: "antigravity",
					sessionId: session,
					meta: {},
				} as Agent;
				for (let i = 0; i < 20; i++) add(i, `r${i}`);
				await usage.scanner.scan(now);
				expect(writes()).toEqual({ insert: 20 });
				add(20, "r20");
				await usage.scanner.scan(now);
				expect(writes()).toEqual({ insert: 1 });
				expect((await usage.localAgent(agent)).tokens).toMatchObject({
					input: 21 * 100,
					records: 21,
				});
				// A changed file whose responses are the same writes nothing.
				const later = new Date(now + 60_000);
				await utimes(join(root, `${session}.db`), later, later);
				await usage.scanner.scan(now);
				expect(writes()).toEqual({});
				add(3, "r3", 500);
				await usage.scanner.scan(now);
				expect(writes()).toEqual({ update: 1 });
				db.prepare("DELETE FROM gen_metadata WHERE idx = 4").run();
				await usage.scanner.scan(now);
				expect(writes()).toEqual({ delete: 1 });
				expect((await usage.localAgent(agent)).tokens).toMatchObject({
					input: 19 * 100 + 500,
					records: 20,
				});
			} finally {
				db.close();
				store.close();
			}
		}));

	test("cached Antigravity rows give the same usage as a full parse", () =>
		withTempDir("pulsar-native-cache-", async (root) => {
			const session = "44444444-4444-4444-8444-444444444444";
			const path = join(root, `${session}.db`);
			const db = new DatabaseSync(path);
			const store = new Store(join(root, "pulsar.db"));
			try {
				db.exec(
					"PRAGMA journal_mode=WAL; CREATE TABLE gen_metadata(idx INTEGER PRIMARY KEY,data BLOB); CREATE TABLE steps(idx INTEGER PRIMARY KEY,metadata BLOB); CREATE TABLE trajectory_meta(cascade_id TEXT)",
				);
				db.prepare("INSERT INTO trajectory_meta VALUES(?)").run(session);
				const now = Date.now();
				const clock = (idx: number, ago = 0) =>
					db
						.prepare("INSERT OR REPLACE INTO steps VALUES(?,?)")
						.run(
							1000 + idx,
							Uint8Array.from(field(1, num(1, Math.floor(now / 1000) - ago))),
						);
				const add = (idx: number, id: string, input = 100, used = 1000) => {
					const meta = [
						...field(4, [...num(2, input), ...num(3, 7), ...field(7, id)]),
						...field(9, field(10, [...num(1, used), ...num(4, 200_000)])),
						...field(19, "gemini-4-neon"),
					];
					db.prepare("INSERT OR REPLACE INTO gen_metadata VALUES(?,?)").run(
						idx,
						Uint8Array.from([
							...field(2, varint(1000 + idx)),
							...field(1, meta),
						]),
					);
				};
				const put = (
					idx: number,
					id: string,
					input?: number,
					used?: number,
				) => {
					add(idx, id, input, used);
					clock(idx);
				};
				const roots = () => ({ ...rootsIn(root), antigravity: root });
				const usage = new Usage(store, { roots });
				const stored = (from: Store) => [
					from.db
						.prepare(
							"SELECT hour,model,session,input,output,records FROM usage_hourly ORDER BY hour,model",
						)
						.all(),
					from.db
						.prepare(
							"SELECT response,at,input FROM usage_native_responses ORDER BY response",
						)
						.all(),
					from.db
						.prepare("SELECT state FROM usage_files WHERE path=?")
						.all(path),
				];
				let at = now;
				const tick = (ms: number) => {
					at += ms;
					return at;
				};
				let copies = 0;
				// The scanner that keeps its rows must agree with one that never had any.
				const check = async () => {
					const later = new Date(tick(1000));
					await utimes(path, later, later);
					await usage.scanner.scan(at);
					const other = new Store(join(root, `full-${copies++}.sqlite`));
					try {
						await new Usage(other, { roots }).scanner.scan(at);
						expect(stored(store)).toEqual(stored(other));
					} finally {
						other.close();
					}
				};

				for (let i = 0; i < 40; i++) put(i, `a${i}`);
				await check();
				put(40, "a40", 100, 2000);
				await check();
				// The last row grows in place.
				put(40, "a40", 101, 2001);
				await check();
				// An old row changes size.
				put(5, "a5", 70_000);
				await check();
				// The row comes first and its step clock comes later.
				add(41, "a41");
				for (let i = 42; i < 60; i++) put(i, `a${i}`);
				await check();
				clock(41);
				await check();
				// A rewind to a shorter table.
				db.exec("DELETE FROM gen_metadata WHERE idx >= 30");
				await check();
				// A rewind that uses the same indexes again, with rows of the same
				// length, and passes the old row count before the next scan.
				for (let i = 12; i < 30; i++) put(i, `b${i}`);
				for (let i = 30; i < 33; i++) put(i, `b${i}`);
				await check();
				// A last row with no usage still sets the model and the context.
				put(33, "b33", 0, 9000);
				await check();
				// A gap that new rows hide from the row count.
				db.exec("DELETE FROM gen_metadata WHERE idx = 3");
				put(34, "b34");
				put(35, "b35");
				await check();

				const full = (await antigravityUsage(path, session))!;
				const proto = Object.getPrototypeOf(db) as DatabaseSync;
				const prepare = proto.prepare;
				let parsed = 0;
				let prepared = 0;
				proto.prepare = function (this: DatabaseSync, sql: string) {
					const query = prepare.call(this, sql);
					if (!sql.startsWith("SELECT substr(data")) return query;
					prepared++;
					const get = query.get.bind(query);
					// Each parsed row starts with a read of its first byte.
					query.get = ((...args: Parameters<typeof query.get>) => {
						if (Number(args[0]) === 1) parsed++;
						return get(...args);
					}) as typeof query.get;
					return query;
				};
				try {
					put(36, "b36");
					const next = (await antigravityUsage(path, session, full.rows))!;
					expect(next.records).toHaveLength(full.records.length + 1);
					expect(parsed).toBe(9);
					expect(prepared).toBe(1);
				} finally {
					proto.prepare = prepare;
				}

				const cache = (
					usage.scanner as unknown as { antigravity: Map<string, unknown> }
				).antigravity;
				await check();
				expect([...cache.keys()]).toEqual([path]);
				// An old row edited to the same length is found by the first scan of
				// a changed file an hour after the last full read.
				put(1, "z1");
				await usage.scanner.scan(tick(3_600_000));
				await check();
				// Nothing changed for an hour: the rows are released.
				await usage.scanner.scan(tick(3_600_000));
				expect(cache.size).toBe(0);
				await check();
				expect(cache.size).toBe(1);
				db.close();
				for (const s of ["", "-wal", "-shm"])
					await rm(`${path}${s}`, { force: true });
				await usage.scanner.scan(tick(1000));
				expect(cache.size).toBe(0);
			} finally {
				if (db.isOpen) db.close();
				store.close();
			}
		}));
});
