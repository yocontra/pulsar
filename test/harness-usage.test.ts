import { describe, expect, test } from "bun:test";
import {
	appendFile,
	copyFile,
	mkdir,
	rename,
	writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { antigravityModel } from "../src/harnesses/antigravity-usage.ts";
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
	test("Qwen ledger counts each response once across sessions, appends and rewrites", () =>
		withTempDir("pulsar-qwen-usage-", async (root) => {
			const store = new Store(":memory:");
			const path = join(root, "token-usage-2026-11.jsonl");
			const first = crypto.randomUUID();
			const second = crypto.randomUUID();
			const oldExecution = crypto.randomUUID();
			const timestamp = new Date().toISOString();
			const row = (overrides: Record<string, unknown>) =>
				JSON.stringify({
					schemaVersion: 1,
					id: crypto.randomUUID(),
					executionId: crypto.randomUUID(),
					sessionId: first,
					model: "gpt-4o",
					authType: "openai",
					timestamp,
					inputTokens: 23,
					cachedTokens: 5,
					outputTokens: 4,
					thoughtsTokens: 2,
					totalTokens: 27,
					...overrides,
				});
			const one = row({ executionId: oldExecution });
			const other = row({ sessionId: second });
			const missingSplit = row({
				model: "claude-sonnet",
				authType: "anthropic",
				totalTokens: 29,
			});
			try {
				const usage = new Usage(store, {
					roots: () => ({ ...rootsIn(root), qwenUsage: root }),
				});
				const agent = (sessionId: string) =>
					agentRecord({ id: `qwen:${sessionId}`, sessionId, harness: "qwen" });
				await writeFile(path, `${one}\n${other}\n${missingSplit}`);
				await usage.scanner.scan();
				expect((await usage.localAgent(agent(first))).tokens).toMatchObject({
					input: 18,
					output: 4,
					cacheRead: 5,
					records: 1,
				});
				await appendFile(path, "\n");
				await usage.scanner.scan();
				const indexed = await usage.localAgent(agent(first));
				expect(indexed.tokens).toMatchObject({
					input: 18,
					inputUnspecified: 18,
					output: 10,
					cacheRead: 10,
					records: 2,
				});
				expect(indexed.models.map((r) => [r.model, r.records])).toEqual([
					["claude-sonnet", 1],
					["gpt-4o", 1],
				]);
				await writeFile(
					`${path}.new`,
					[
						row({ executionId: oldExecution }),
						row({ totalTokens: 900 }),
						row({ sessionId: second, model: "gpt-4o-mini" }),
						one,
						other,
						missingSplit,
						"",
					].join("\n"),
				);
				await rename(`${path}.new`, path);
				await usage.scanner.scan();
				expect((await usage.localAgent(agent(first))).tokens).toEqual(
					indexed.tokens,
				);
				expect(
					(await usage.localAgent(agent(second))).models.map((r) => r.model),
				).toEqual(["gpt-4o", "gpt-4o-mini"]);
			} finally {
				store.close();
			}
		}));

	test("Goose per-response ledger preserves multi-step totals, model, and unknown cache split", () =>
		withTempDir("pulsar-goose-usage-", async (root) => {
			const path = join(root, "goose.db");
			const mirror = join(root, "copied.db");
			const source = new DatabaseSync(path);
			const store = new Store(":memory:");
			const now = Math.floor(Date.now() / 1000);
			try {
				source.exec(`CREATE TABLE sessions (id TEXT PRIMARY KEY, working_dir TEXT);
					INSERT INTO sessions VALUES ('20261130_1','/work'),('20261130_2','/work');
					CREATE TABLE usage_ledger (
					id INTEGER PRIMARY KEY AUTOINCREMENT,session_id TEXT,created_timestamp INTEGER,model TEXT,input_tokens INTEGER,
					output_tokens INTEGER,total_tokens INTEGER,cache_read_tokens INTEGER,cache_write_tokens INTEGER,cost_source TEXT);`);
				const add = source.prepare(`INSERT INTO usage_ledger
					(session_id,created_timestamp,model,input_tokens,output_tokens,total_tokens,cache_read_tokens,cache_write_tokens,cost_source)
					VALUES (?,?,?,?,?,?,?,?,?)`);
				add.run("20261130_1", now, "gpt-4o", 23, 4, 27, 5, null, "estimated");
				add.run("20261130_1", now, "gpt-4o", 46, 10, 56, 11, null, "estimated");
				// The native store includes a synthetic aggregate for old history.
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
				expect(await scanGooseUsage(store, path, (now - 1) * 1000)).toBe(2);
				expect(await scanGooseUsage(store, path, (now - 1) * 1000)).toBe(0);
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
				add.run("20261130_2", now, "gpt-4o-mini", 10, 5, 15, 3, 2, null);
				add.run("20261130_2", now, "gpt-4o-mini", 10, 5, 14, 3, 2, null);
				expect(await scanGooseUsage(store, path, (now - 1) * 1000)).toBe(2);
				await copyFile(path, mirror);
				await scanGooseUsage(store, mirror, (now - 1) * 1000);
				expect(await scanGooseUsage(store, mirror, (now - 1) * 1000)).toBe(0);
				const usage = new Usage(store);
				const id = "goose:20261130_1";
				const agent = agentRecord({
					id,
					sessionId: "20261130_1",
					harness: "goose",
					meta: { acp: "1" },
				});
				const own = cleanAgentUsage(await usage.localAgent(agent));
				expect(own.tokens).toMatchObject({
					input: 0,
					inputUnspecified: 88,
					output: 22,
					cacheRead: 16,
					records: 3,
				});
				expect(own.models.map((m) => [m.model, m.records])).toEqual([
					["gpt-4o", 2],
					["gpt-4o-mini", 1],
				]);
				expect(usage.priceAgent(id, own).cost).toBeNull();
				const estimated = cleanAgentUsage({
					...own,
					reportedCost: { amount: 0.002, source: "estimated" },
				});
				expect(usage.priceAgent(id, estimated)).toMatchObject({
					cost: 0.002,
					costSources: ["estimated"],
					providerEstimate: true,
					byModel: [
						{ model: "gpt-4o", cost: null, records: 2 },
						{ model: "gpt-4o-mini", cost: null, records: 1 },
					],
				});
				const pool = cleanLocalUsage(usage.local("24h", 0))!;
				expect(pool.rows).toMatchObject([
					{
						model: "gpt-4o",
						input: 0,
						inputUnspecified: 53,
						cacheRead: 16,
						records: 2,
					},
					{
						model: "gpt-4o-mini",
						input: 5,
						inputUnspecified: 35,
						cacheRead: 3,
						cacheWriteUnspecified: 2,
						records: 2,
					},
				]);
				expect(
					(
						await usage.report("24h", 0, { id: "local", name: "Local" }, null)
					).rows.every((row) => row.cost === null),
				).toBe(true);
			} finally {
				source.close();
				store.close();
			}
		}));

	const kimiWire = (
		agentId: string,
		model: string,
		usage: object,
		time: number,
		uuid = crypto.randomUUID(),
	) =>
		[
			{
				type: "context.append_loop_event",
				event: { type: "step.begin", uuid },
			},
			{ type: "usage.record", model, usage, usageScope: "turn" },
			{
				type: "context.append_loop_event",
				event: { type: "step.end", uuid, usage },
			},
		].map((row) => `${JSON.stringify({ agentId, time, ...row })}\n`);

	test("Kimi counts exact committed main-agent steps with model, cache and idempotent resume", () =>
		withTempDir("pulsar-kimi-usage-", async (root) => {
			const store = new Store(":memory:");
			const sessionId = `session_${crypto.randomUUID()}`;
			const agents = join(root, "wd_workspace", sessionId, "agents");
			const path = join(agents, "main", "wire.jsonl");
			const now = Date.now();
			const usage = {
				inputOther: 18,
				inputCacheRead: 5,
				inputCacheCreation: 7,
				output: 4,
			};
			const first = kimiWire("main", "fixture-a", usage, now);
			const second = kimiWire("main", "fixture-b", usage, now);
			try {
				await mkdir(join(agents, "main"), { recursive: true });
				await mkdir(join(agents, "child"), { recursive: true });
				await writeFile(
					join(agents, "child", "wire.jsonl"),
					kimiWire("main", "child-only", usage, now).join(""),
				);
				await writeFile(path, first.slice(0, 2).join(""));
				const index = new Usage(store, {
					roots: () => ({ ...rootsIn(root), kimiSessions: root }),
				});
				const report = () =>
					index.localAgent(agentRecord({ harness: "kimi", sessionId }));
				await index.scanner.scan();
				expect((await report()).tokens.records).toBe(0);
				await appendFile(
					path,
					first.slice(2).join("") + second.join("") + first.join(""),
				);
				await index.scanner.scan();
				const saved = await report();
				expect(saved.tokens).toMatchObject({
					input: 36,
					cacheRead: 10,
					cacheWriteUnspecified: 14,
					output: 8,
					records: 2,
				});
				expect(saved.models.map((row) => row.model)).toEqual([
					"fixture-a",
					"fixture-b",
				]);
				await index.scanner.scan();
				expect(await report()).toEqual(saved);
			} finally {
				store.close();
			}
		}));

	test("Kimi attributes child steps to their own session and includes each once in parent and machine totals", () =>
		withTempDir("pulsar-kimi-family-", async (root) => {
			const store = new Store(":memory:");
			const now = Date.now();
			const agent = (id: string) =>
				agentRecord({ harness: "kimi", sessionId: id });
			const wire = (agentId: string, model: string, output: number) =>
				kimiWire(
					agentId,
					model,
					{
						inputOther: 3,
						inputCacheRead: 2,
						inputCacheCreation: 1,
						output,
					},
					now,
				).join("");
			async function session(steps: number, childModel: string) {
				const id = `session_${crypto.randomUUID()}`;
				const dir = join(root, "wd_fixture", id);
				const agents = join(dir, "agents");
				const state: Record<string, unknown> = {
					main: { type: "main", homedir: join(agents, "main") },
				};
				for (const [key, parent] of [
					["agent-0", "main"],
					["agent-1", "agent-0"],
					["agent-2", "agent-2"],
					["agent-3", "missing"],
					["agent-4", "main"],
				]) {
					state[key!] = {
						type: "sub",
						parentAgentId: parent,
						homedir: join(agents, key === "agent-4" ? "agent-0" : key!),
					};
				}
				for (const key of Object.keys(state))
					await mkdir(join(agents, key), { recursive: true });
				await writeFile(
					join(dir, "state.json"),
					JSON.stringify({ id, agents: state }),
				);
				const main = wire("main", "parent", 4);
				const first = wire("agent-0", childModel, steps);
				const mirror = `${JSON.stringify({ type: "subagent.completed", subagentId: "agent-0", usage: { inputOther: 3, output: steps }, time: now })}\n`;
				await writeFile(join(agents, "main", "wire.jsonl"), main + mirror);
				await writeFile(
					join(agents, "agent-0", "wire.jsonl"),
					first + first + wire("main", "wrong", 100),
				);
				await writeFile(
					join(agents, "agent-1", "wire.jsonl"),
					wire("agent-1", "nested", 2),
				);
				for (const key of ["agent-2", "agent-3", "agent-4"])
					await writeFile(
						join(agents, key, "wire.jsonl"),
						wire(key, "unowned", 123),
					);
				return id;
			}
			try {
				const [rootId, other] = await Promise.all([
					session(13, "first"),
					session(7, "other"),
				]);
				const scanner = () =>
					new Usage(store, {
						roots: () => ({ ...rootsIn(root), kimiSessions: root }),
					});
				const usage = scanner();
				await usage.scanner.scan();
				await scanner().scanner.scan();
				const total = await usage.localAgent(agent(rootId));
				expect(total.tokens).toMatchObject({
					input: 9,
					output: 19,
					cacheRead: 6,
					cacheWriteUnspecified: 3,
					records: 3,
				});
				expect(total.models.map((m) => m.model).sort()).toEqual([
					"first",
					"nested",
					"parent",
				]);
				expect((await usage.localAgent(agent(other))).tokens.output).toBe(13);
				expect(
					(await usage.localAgent(agent(`${rootId}/sub:agent-0`))).tokens,
				).toMatchObject({ records: 1, output: 13 });
				expect(
					(await usage.localAgent(agent(`${other}/sub:agent-0`))).tokens.output,
				).toBe(7);
				const global = usage.local("24h", 0);
				expect(global.rows.reduce((n, row) => n + row.records, 0)).toBe(6);
				expect(global.rows.reduce((n, row) => n + row.output, 0)).toBe(32);
				expect(global.sessions).toEqual([{ harness: "kimi", count: 2 }]);
			} finally {
				store.close();
			}
		}));

	test("native Antigravity prices each generation's model, including WAL appends, without rebilling replayed responses", () =>
		withTempDir("pulsar-native-usage-", async (root) => {
			const session = "11111111-1111-4111-8111-111111111111";
			const db = new DatabaseSync(join(root, `${session}.db`));
			const store = new Store(join(root, "pulsar.db"));
			try {
				db.exec(
					"PRAGMA journal_mode=WAL; CREATE TABLE gen_metadata(idx INTEGER PRIMARY KEY,data BLOB); CREATE TABLE steps(idx INTEGER PRIMARY KEY,metadata BLOB); CREATE TABLE trajectory_meta(cascade_id TEXT)",
				);
				db.prepare("INSERT INTO trajectory_meta VALUES(?)").run(session);
				const now = Date.now();
				const add = (
					idx: number,
					model: string,
					id: string,
					input = 1000000,
				) => {
					const usage = [
						...num(2, input),
						...num(3, 10),
						...num(5, 30),
						...num(9, 4),
						...num(10, 6),
						...field(7, id),
					];
					const meta = [
						...field(4, usage),
						...field(9, field(10, [...num(1, 1200), ...num(4, 512000)])),
						...field(19, model),
					];
					const gen = [
						...field(2, varint(130 + idx)),
						...field(3, "p".repeat(10000)),
						...field(1, meta),
					];
					db.prepare("INSERT OR REPLACE INTO gen_metadata VALUES(?,?)").run(
						idx,
						Uint8Array.from(gen),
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
				await usage.scanner.scan(now);
				const report = await usage.localAgent(agent);
				expect(report.tokens).toMatchObject({
					input: 2000000,
					cacheRead: 60,
					output: 20,
					records: 2,
				});
				expect(report.models.map((m) => m.model).sort()).toEqual([
					"gemini-4-hydrogen",
					"gemini-4-neon",
				]);
				expect(report.context).toEqual({ used: 1200, window: 512000 });
				expect(antigravityModel(session, root)).toBe("gemini-4-neon");
				expect(usage.priceAgent(session, report).cost).toBeCloseTo(
					4.50023175,
					7,
				);
				store.db.exec(
					"UPDATE usage_files SET offset=17; UPDATE usage_hourly SET input=input+123",
				);
				await usage.scanner.scan(now);
				expect((await usage.localAgent(agent)).tokens.input).toBe(2000000);
				add(0, "gemini-4-hydrogen-tiered-max", "one", 300);
				db.prepare("INSERT INTO gen_metadata VALUES(3,?)").run(
					new Uint8Array(),
				);
				await usage.scanner.scan(now);
				const corrected = await usage.localAgent(agent);
				expect(corrected.tokens.input).toBe(1000300);
				expect(corrected.model).toBe("gemini-4-neon");
				expect(
					(await usage.localAgent(agent)).models.map((m) => m.model).sort(),
				).toEqual(["gemini-4-hydrogen", "gemini-4-neon"]);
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
				const otherAgent = { ...agent, sessionId: other };
				expect((await usage.localAgent(otherAgent)).tokens.records).toBe(0);
				db.exec("DELETE FROM gen_metadata WHERE idx=0");
				await usage.scanner.scan(now);
				expect((await usage.localAgent(agent)).tokens.records).toBe(1);
				expect((await usage.localAgent(otherAgent)).tokens).toMatchObject({
					records: 1,
					input: 300,
				});
				db.exec("DELETE FROM trajectory_meta");
				expect(antigravityModel(session, root)).toBeNull();
			} finally {
				db.close();
				store.close();
			}
		}));
});
