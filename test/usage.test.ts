import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "../src/store.ts";
import type { Agent } from "../src/types.ts";
import { AcpUsageWriter } from "../src/usage/acp.ts";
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
