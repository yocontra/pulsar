import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { AcpUsageWriter } from "../src/harnesses/acp-usage.ts";
import { Store } from "../src/store.ts";
import type { Agent } from "../src/types.ts";
import { storeAcpTurnUsage } from "../src/usage/acp-turn.ts";
import { cleanAgentUsage, range, Usage } from "../src/usage/index.ts";
import { type FileState, parseLine } from "../src/usage/parse.ts";
import {
	costOf,
	DEFAULT_PRICES,
	normalizeModel,
	priceFor,
	priceTable,
	tagLocal,
} from "../src/usage/prices.ts";
import {
	append,
	claudeLine,
	claudeUserLine,
	codexLines,
	rootsIn,
	write,
} from "./usage-fixtures.ts";

const HOUR = 3_600_000,
	DAY = 24 * HOUR,
	NOW = Date.now(),
	T = Math.floor((NOW - 2 * HOUR) / HOUR) * HOUR + 60_000;

let dir: string, store: Store, usage: Usage;
beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "pulsar-usage-"));
	store = new Store(join(dir, "pulsar.db"));
	usage = new Usage(store, { roots: () => rootsIn(dir) });
});
afterEach(() => {
	store.close();
	rmSync(dir, { recursive: true, force: true });
});

const claudeFile = (s: string) =>
		join(dir, "claude", "projects", "-work-app", `${s}.jsonl`),
	totals = () => {
		const sum = {
			input: 0,
			cacheRead: 0,
			cacheWrite5m: 0,
			cacheWrite1h: 0,
			output: 0,
			records: 0,
		};
		for (const r of usage.local("7d", 0).rows)
			for (const k of Object.keys(sum) as (keyof typeof sum)[]) sum[k] += r[k];
		return sum;
	},
	agent = (harness: string, sessionId: string) =>
		({
			id: `${harness}:${sessionId}`,
			harness,
			sessionId,
			pid: null,
			cwd: "/work/app",
		}) as unknown as Agent;

describe("usage parsers, scanner & pricing", () => {
	test("expired rows leave on the first scan and then once per hour", async () => {
		const now = Date.now(),
			minute = 60_000;
		const plant = (key: number) =>
			store.db
				.prepare("INSERT INTO usage_seen (key, at) VALUES (?, ?)")
				.run(key, now - 101 * 24 * 60 * minute);
		const seen = () =>
			store.db
				.prepare("SELECT key FROM usage_seen ORDER BY key")
				.all()
				.map((r) => Number(r.key));
		plant(1);
		await usage.scanner.scan(now);
		expect(seen()).toEqual([]);
		plant(2);
		await usage.scanner.scan(now + minute);
		await usage.scanner.scan(now + 59 * minute);
		expect(seen()).toEqual([2]);
		await usage.scanner.scan(now + 60 * minute);
		expect(seen()).toEqual([]);
		plant(3);
		// A clock that moves back must not stop the prune.
		await usage.scanner.scan(now);
		expect(seen()).toEqual([]);
	});

	test("Claude & Codex parse usage, dedupe & context", () => {
		const s: FileState = {};
		expect(
			parseLine(
				"claude",
				claudeLine({
					id: "msg_1",
					t: T,
					input: 3,
					read: 100,
					w5m: 20,
					w1h: 7,
					output: 9,
				}),
				s,
			),
		).toMatchObject({
			model: "claude-opus-5-5",
			input: 3,
			cacheRead: 100,
			cacheWrite5m: 20,
			cacheWrite1h: 7,
			output: 9,
			dedupeId: "msg_1",
		});
		expect([
			s.cwd,
			s.context,
			parseLine("claude", claudeUserLine(T), s),
			parseLine("claude", "{bad", s),
		]).toEqual(["/work/app", { used: 130, window: null }, null, null]);

		const lines = codexLines(T, "gpt-6.2", [
				[1000, 600, 50],
				[2500, 2000, 80],
			]),
			cs: FileState = {};
		lines.push(lines[3]!);
		expect(
			lines.map((l) => parseLine("codex", l, cs)).filter(Boolean),
		).toMatchObject([
			{ model: "gpt-6.2", input: 400, cacheRead: 600, output: 50 },
			{ input: 100, cacheRead: 1400, output: 30 },
		]);
		expect([cs.context, cs.cwd]).toEqual([
			{ used: 1530, window: 400_000 },
			"/work/api",
		]);
	});

	test("Haiku long-context tiering, rewrites, partial lines, pricing & ACP", async () => {
		const model = "claude-haiku-5-5-20261001",
			atLimit = claudeLine({
				id: "at",
				t: T,
				model,
				input: 20000,
				read: 50000,
				w5m: 10000,
				w1h: 20000,
				output: 500,
			}),
			above = claudeLine({
				id: "above",
				t: T,
				model,
				input: 20001,
				read: 50000,
				w5m: 10000,
				w1h: 20000,
				output: 500,
			}),
			multi = JSON.parse(
				claudeLine({ id: "multi", t: T, model, input: 120000, output: 100 }),
			);
		multi.message.usage.iterations = [
			{ type: "message", input_tokens: 60000, output_tokens: 50 },
			{ type: "message", input_tokens: 60000, output_tokens: 50 },
		];
		const advisor = JSON.parse(
			claudeLine({ id: "parent", t: T, input: 8, output: 4 }),
		);
		advisor.message.usage.iterations = [
			{ type: "message", input_tokens: 8, output_tokens: 4 },
			{
				type: "advisor_message",
				model,
				input_tokens: 101000,
				output_tokens: 5,
			},
		];
		write(claudeFile("tier"), [
			atLimit,
			above,
			above,
			JSON.stringify(multi),
			JSON.stringify(advisor),
		]);
		await usage.scanner.scan();
		const priced = async () =>
				usage
					.priceAgent(
						"peer/claude:tier",
						cleanAgentUsage(await usage.localAgent(agent("claude", "tier"))),
					)
					.byModel!.find((m) => m.model === model)!.cost,
			base = DEFAULT_PRICES["claude-haiku-5-5"]!,
			whole = {
				input: 261001,
				cacheRead: 100000,
				cacheWrite5m: 20000,
				cacheWrite1h: 40000,
				output: 1105,
			},
			long = {
				input: 121001,
				cacheRead: 50000,
				cacheWrite5m: 10000,
				cacheWrite1h: 20000,
				output: 505,
			};
		expect(await priced()).toBeCloseTo(
			costOf(whole, base) + 4 * costOf(long, base),
			12,
		);
		usage.setPrice("claude-haiku-5-5", { ...base });
		expect(await priced()).toBeCloseTo(costOf(whole, base), 12);
		store.metaSet("usage.prices", JSON.stringify({ "claude-haiku-5-5": null }));
		expect(await priced()).toBeNull();

		store.db.exec("DELETE FROM usage_hourly; DELETE FROM usage_files;");
		const rw = claudeFile("s-rw");
		write(rw, [
			claudeLine({ id: "rw_1", t: T, input: 10 }),
			claudeLine({ id: "rw_2", t: T, input: 20 }),
			claudeLine({ id: "rw_3", t: T, input: 40 }),
		]);
		await usage.scanner.scan();
		write(rw, [
			claudeLine({ id: "rw_1", t: T, input: 10 }),
			claudeLine({ id: "rw_4", t: T, input: 80 }),
		]);
		const part = claudeFile("s-p"),
			next = claudeLine({ id: "msg_p2", t: T, input: 20 });
		write(
			part,
			[claudeLine({ id: "msg_p1", t: T, input: 10 })],
			next.slice(0, 40),
		);
		write(claudeFile("old"), [
			claudeLine({ id: "old", t: NOW - 120 * DAY, input: 99 }),
			claudeLine({ id: "new", t: T, input: 1 }),
		]);
		await usage.scanner.scan();
		append(part, `${next.slice(40)}\n`);
		await usage.scanner.scan();
		expect(totals().input).toBe(181);

		const tbl = priceTable({});
		expect([
			normalizeModel("anthropic/claude-opus-4-8"),
			normalizeModel("claude-opus-5-5[1m]"),
			priceFor("claude-opus-5-5", tbl)?.input,
			priceFor("acme-coder-9", tbl),
			range("7d", Date.UTC(2026, 10, 19, 15, 30), -480).from,
		]).toEqual([
			"claude-opus-4-8",
			"claude-opus-5-5",
			4,
			null,
			Date.UTC(2026, 10, 13, 8),
		]);

		const oldHome = process.env.PULSAR_HOME;
		process.env.PULSAR_HOME = dir;
		try {
			mkdirSync(join(dir, "acp"));
			const ses = agent("antigravity", "managed");
			ses.meta = { acp: "1" };
			const writer = new AcpUsageWriter(
				{ harness: ses.harness, sessionId: "managed" },
				() => {},
			);
			writer.add({
				used: 60,
				size: 1000,
				cost: { amount: 0.4, currency: "USD" },
			});
			await writer.finish();
			expect(
				usage.priceAgent(ses.id, cleanAgentUsage(await usage.localAgent(ses))),
			).toMatchObject({
				cost: 0.4,
				context: { used: 60, window: 1000 },
				costSources: ["reported"],
			});
		} finally {
			if (oldHome === undefined) delete process.env.PULSAR_HOME;
			else process.env.PULSAR_HOME = oldHome;
		}

		const t = {
			input: 100,
			cacheRead: 0,
			cacheWrite5m: 0,
			cacheWrite1h: 0,
			output: 3,
			records: 1,
		};
		expect(
			usage.priceAgent(
				"peer/claude:old",
				cleanAgentUsage({
					tokens: t,
					models: [
						{ ...t, model: "claude-sonnet-5-5" },
						{
							...t,
							inputUnspecified: 80,
							cacheWriteUnspecified: 20,
							model: tagLocal("llama"),
						},
						{ ...t, model: "unknown" },
					],
					reportedCost: { amount: -1, source: "reported" },
				}),
			),
		).toMatchObject({
			cost: null,
			pricedSubtotal: 0.00023,
			tokenSources: ["reported", "local"],
		});
	});
});

test("OpenCode combines native generations, skips fork copies and prefers native counts over ACP", async () => {
	const path = join(dir, "opencode", "opencode.db");
	mkdirSync(join(dir, "opencode"));
	const db = new DatabaseSync(path);
	try {
		db.exec(`CREATE TABLE message(id TEXT PRIMARY KEY,session_id TEXT,time_created INTEGER,time_updated INTEGER,data TEXT);
 CREATE TABLE session_message(id TEXT PRIMARY KEY,session_id TEXT,time_created INTEGER,time_updated INTEGER,data TEXT,type TEXT,seq INTEGER);
 CREATE TABLE session_v2(id TEXT PRIMARY KEY,fork_session_id TEXT,fork_boundary TEXT,time_created INTEGER);`);
		const data = JSON.stringify({
			model: { id: "gpt-6" },
			tokens: {
				input: 12,
				output: 4,
				reasoning: 2,
				cache: { read: 80, write: 3 },
			},
		});
		const put = db.prepare(
			"INSERT INTO session_message VALUES (?,?,?,?,?,?,?)",
		);
		put.run("a", "s", T, T, data, "assistant", 1);
		put.run("b", "s", T, T, data, "compaction", 2);
		put.run("bad", "s", T, T, "{", "assistant", 3);
		put.run("user", "s", T, T, data, "user", 4);
		db.prepare("INSERT INTO session_v2 VALUES (?,?,?,?)").run(
			"fork",
			"s",
			JSON.stringify({ type: "through", messageID: "b" }),
			T + 1,
		);
		put.run("copy", "fork", T, T, data, "assistant", 1);
		put.run("new", "fork", T + 2, T + 2, data, "assistant", 2);
		const old = db.prepare("INSERT INTO message VALUES (?,?,?,?,?)");
		old.run("a", "s", T, T, data);
		old.run(
			"older",
			"legacy",
			T,
			T,
			JSON.stringify({
				role: "assistant",
				modelID: "gpt-6",
				tokens: { input: 4, output: 1 },
			}),
		);
		const fallback = (sessionId: string) =>
			storeAcpTurnUsage(
				store,
				{ harness: "opencode", sessionId, project: null },
				{
					id: randomUUID(),
					at: T,
					usage: { inputTokens: 200, outputTokens: 1, totalTokens: 201 },
				},
			);
		fallback("s");
		fallback("onlyACP");
		await usage.scanner.scan();
		fallback("s");
		const read = async (id: string) =>
			(await usage.localAgent(agent("opencode", id))).tokens;
		expect(await read("s")).toMatchObject({
			input: 24,
			output: 12,
			cacheRead: 160,
			cacheWriteUnspecified: 6,
			records: 2,
		});
		expect(await read("legacy")).toMatchObject({ input: 4, records: 1 });
		expect(await read("fork")).toMatchObject({ input: 12, records: 1 });
		expect(await read("onlyACP")).toMatchObject({ input: 200, records: 1 });
		expect(totals()).toMatchObject({ records: 5, input: 240 });
		db.prepare(
			"UPDATE session_message SET data=?, time_updated=? WHERE id='a'",
		).run(JSON.stringify({ modelID: "new", tokens: { input: 9 } }), T + 5);
		await usage.scanner.scan();
		await usage.scanner.scan();
		expect(await read("s")).toMatchObject({ input: 21, records: 2 });
		expect(totals()).toMatchObject({ records: 5, input: 237 });
	} finally {
		db.close();
	}
});

test("pi and omp backfill auxiliary entries without replaying assistant spend", async () => {
	for (const h of ["pi", "omp"] as const) {
		const file = join(rootsIn(dir)[h]!, "work", "date_session.jsonl");
		const records = [
			{
				type: "message",
				message: {
					role: "assistant",
					model: "alias",
					responseModel: "actual",
					usage: { input: 12, output: 2 },
				},
			},
			{ type: "message", message: { role: "toolResult", usage: { input: 4 } } },
			{ type: "branch_summary", usage: { input: 8 } },
			{ type: "compaction", usage: { input: 16 } },
			{ type: "usage", model: "aux", usage: { output: 3, reasoning: 1 } },
			{
				type: "model_usage",
				purpose: "job-caption",
				provider: "opencode-go",
				model: "deepseek-v4.1-flash",
				usage: {
					input: 316,
					output: 120,
					cacheRead: 256,
					reasoningTokens: 120,
					totalTokens: 692,
				},
			},
		];
		write(
			file,
			records.map((r, i) =>
				JSON.stringify({ ...r, id: String(i), timestamp: T + i }),
			),
		);
		await usage.scanner.scan();
		const read = () => usage.localAgent(agent(h, "session"));
		expect((await read()).tokens).toMatchObject({
			input: 356,
			cacheRead: 256,
			output: 125,
			records: 6,
		});
		expect((await read()).model).toBe("actual");
		store.db
			.prepare("UPDATE usage_files SET state='{}' WHERE path=?")
			.run(file);
		store.db
			.prepare("DELETE FROM usage_hourly WHERE harness=? AND model<>'actual'")
			.run(h);
		store.db.exec("DELETE FROM usage_seen");
		await usage.scanner.scan();
		expect((await read()).tokens).toMatchObject({
			input: 356,
			cacheRead: 256,
			output: 125,
			records: 6,
		});
	}
});

test("Codex limits backfill ends when a line fills the whole read window", async () => {
	const file = join(
		rootsIn(dir).codex!,
		"2026",
		"11",
		"20",
		`rollout-x-${randomUUID()}.jsonl`,
	);
	write(file, [
		...codexLines(T, "gpt-5.5", [[100, 0, 10]]),
		JSON.stringify({ type: "response_item", payload: "x".repeat(300_000) }),
	]);
	await usage.scanner.scan();
	store.db.exec("DELETE FROM meta WHERE key = 'usage.limitsBackfilled'");
	const done = await Promise.race([
		usage.scanner.scan().then(() => true),
		new Promise<boolean>((r) => setTimeout(r, 2000, false)),
	]);
	expect([done, !!store.metaGet("usage.limitsBackfilled")]).toEqual([
		true,
		true,
	]);
});
