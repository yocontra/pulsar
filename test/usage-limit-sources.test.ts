/**
 * Limit readings outside session files (src/usage/limit-sources.ts):
 * Claude Code's cached `/usage` answer and OpenCode Go hard stops in
 * OpenCode's database. All samples are synthetic.
 */
import {
	afterEach,
	beforeEach,
	describe,
	expect,
	setDefaultTimeout,
	spyOn,
	test,
} from "bun:test";
import {
	mkdirSync,
	mkdtempSync,
	rmSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "../src/store.ts";
import { Usage } from "../src/usage/index.ts";
import {
	type AntigravityUsageAnswer,
	antigravityUsageLimits,
	claudeCachedLimits,
	type OpencodeUsageAnswer,
	opencodeGoLimits,
	opencodeLimit,
	readOpencodeLimits,
} from "../src/usage/limit-sources.ts";
import { rootsIn } from "./usage-fixtures.ts";

const { DatabaseSync } = createRequire(import.meta.url)(
	"node:sqlite",
) as typeof import("node:sqlite");

setDefaultTimeout(20_000);

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const NOW = Date.now();

/** A `.claude.json` shaped like Claude Code's, with made-up values. */
function claudeState(o: {
	fetchedAt: number;
	five?: number | null;
	week?: number;
	opus?: number;
}) {
	const win = (pct: number, resetIn: number) => ({
		utilization: pct,
		resets_at: new Date(NOW + resetIn).toISOString(),
		limit_dollars: null,
		used_dollars: null,
	});
	return {
		numStartups: 3,
		oauthAccount: {
			accountUuid: "00000000-0000-4000-8000-000000000001",
			emailAddress: "someone@example.test",
			organizationName: "Example Org",
			planDisplayName: "Test Plan",
		},
		cachedUsageUtilization: {
			fetchedAtMs: o.fetchedAt,
			accountUuid: "00000000-0000-4000-8000-000000000001",
			utilization: {
				five_hour: o.five == null ? null : win(o.five, 2 * HOUR),
				seven_day: o.week == null ? null : win(o.week, 3 * DAY),
				seven_day_opus: o.opus == null ? null : win(o.opus, 3 * DAY),
				seven_day_sonnet: null,
				some_internal_name: win(99, DAY),
				extra_usage: { is_enabled: false, utilization: 12 },
				limits: [{ kind: "weekly_all", percent: o.week ?? 0 }],
			},
		},
	};
}

describe("Claude Code's cached /usage", () => {
	test("each named window's percent, reset and the plan name", () => {
		const out = claudeCachedLimits(
			claudeState({ fetchedAt: NOW - HOUR, five: 41, week: 83, opus: 100 }),
		);
		expect(out).toEqual([
			{
				harness: "claude",
				account: "",
				window: "five_hour",
				label: "5-hour",
				usedPercent: 41,
				reached: false,
				cached: true,
				resetsAt: expect.any(Number),
				at: NOW - HOUR,
				plan: "Test Plan",
			},
			{
				harness: "claude",
				account: "",
				window: "seven_day",
				label: "Weekly",
				usedPercent: 83,
				reached: false,
				cached: true,
				resetsAt: expect.any(Number),
				at: NOW - HOUR,
				plan: "Test Plan",
			},
			{
				harness: "claude",
				account: "",
				window: "seven_day_opus",
				label: "Weekly (opus)",
				usedPercent: 100,
				reached: true,
				cached: true,
				resetsAt: expect.any(Number),
				at: NOW - HOUR,
				plan: "Test Plan",
			},
		]);
		expect(Math.abs(out[0]!.resetsAt! - (NOW + 2 * HOUR))).toBeLessThan(1000);
		// Nothing about the account but the plan's name.
		const text = JSON.stringify(out);
		expect(text).not.toContain("example.test");
		expect(text).not.toContain("Example Org");
		expect(text).not.toContain("00000000");
	});

	test("no cache, a null window or a bad shape: nothing", () => {
		expect(claudeCachedLimits({ numStartups: 1 })).toEqual([]);
		expect(claudeCachedLimits(null)).toEqual([]);
		expect(claudeCachedLimits({ cachedUsageUtilization: "x" })).toEqual([]);
		expect(
			claudeCachedLimits(claudeState({ fetchedAt: NOW, five: null, week: 5 })),
		).toHaveLength(1);
	});
});

describe("OpenCode Go hard stops", () => {
	const row = (o: Partial<Parameters<typeof opencodeLimit>[0]>) => ({
		t: NOW,
		provider: "opencode-go",
		errorType: "provider.go-limit",
		retryAfterMs: 3 * DAY,
		message:
			"OpenCode Go weekly usage limit reached. Switch to a free model, or turn on Extra Usage.",
		...o,
	});

	test("the window from the message and the reset from retryAfterMs", () => {
		expect(opencodeLimit(row({}))).toEqual({
			harness: "opencode",
			account: "opencode-go",
			window: "weekly",
			label: "Weekly",
			usedPercent: 100,
			reached: true,
			resetsAt: NOW + 3 * DAY,
			at: NOW,
			plan: null,
		});
		expect(
			opencodeLimit(
				row({ message: "OpenCode Go monthly usage limit reached." }),
			)?.label,
		).toBe("Monthly");
		expect(
			opencodeLimit(
				row({ message: "OpenCode Go rolling usage limit reached." }),
			)?.window,
		).toBe("rolling");
	});

	test("unknown wording: a usage limit without a reset when none is given", () => {
		const l = opencodeLimit(
			row({ message: "Limit reached.", retryAfterMs: null }),
		);
		expect(l?.window).toBe("usage");
		expect(l?.label).toBe("Usage");
		expect(l?.resetsAt).toBeNull();
	});

	test("an overloaded server, no funds or another error is not a plan limit", () => {
		for (const errorType of [
			"provider.rate-limit",
			"provider.quota",
			"provider.free-limit",
			"aborted",
			null,
		])
			expect(opencodeLimit(row({ errorType }))).toBeNull();
	});
});

describe("OpenCode Go meters from OpenCode's server", () => {
	const meter = (percent: number, limited = false, resetIn = DAY) => ({
		percent,
		limited,
		resetsAt: NOW + resetIn,
	});

	test("each window's percent, limited and reset; no workspace details", () => {
		const out = opencodeGoLimits(
			{
				workspace: {
					id: "wrk_test",
					name: "Test Workspace",
					usageURL: "https://example.test/usage",
				},
				go: {
					rolling: meter(37, false, 3 * HOUR),
					weekly: meter(82),
					monthly: meter(64, true, 9 * DAY),
				},
				budgets: [],
			},
			NOW,
		);
		expect(
			out.map((l) => [l.window, l.label, l.usedPercent, l.reached]),
		).toEqual([
			["rolling", "Rolling", 37, false],
			["weekly", "Weekly", 82, false],
			// Limited is the hard stop, whatever the percent says.
			["monthly", "Monthly", 100, true],
		]);
		expect(out[0]).toMatchObject({
			harness: "opencode",
			account: "opencode-go",
			resetsAt: NOW + 3 * HOUR,
			at: NOW,
			plan: "Go",
		});
		const text = JSON.stringify(out);
		expect(text).not.toContain("wrk_test");
		expect(text).not.toContain("Test Workspace");
		expect(text).not.toContain("example.test");
	});

	test("no Go subscription (null data, no go) or a bad meter: nothing", () => {
		expect(opencodeGoLimits(null, NOW)).toEqual([]);
		expect(opencodeGoLimits({ workspace: { id: "w" } }, NOW)).toEqual([]);
		expect(
			opencodeGoLimits(
				{ go: { rolling: { percent: "x" }, weekly: null } },
				NOW,
			),
		).toEqual([]);
	});
});

let dir: string;

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "pulsar-limit-src-"));
});

afterEach(() => {
	rmSync(dir, { recursive: true, force: true });
});

/** An OpenCode 2 database with only the table Pulsar reads. */
function opencodeDb(path: string) {
	mkdirSync(join(path, ".."), { recursive: true });
	const db = new DatabaseSync(path);
	db.exec(`PRAGMA journal_mode = WAL;
CREATE TABLE session_message (
	id TEXT PRIMARY KEY, session_id TEXT NOT NULL, type TEXT NOT NULL,
	seq INTEGER NOT NULL, time_created INTEGER NOT NULL,
	time_updated INTEGER NOT NULL, data TEXT NOT NULL)`);
	let seq = 0;
	const add = (type: string, t: number, data: object) =>
		db
			.prepare("INSERT INTO session_message VALUES (?, 'ses_1', ?, ?, ?, ?, ?)")
			.run(`msg_${++seq}`, type, seq, t, t, JSON.stringify(data));
	const stop = (t: number, period = "weekly") =>
		add("assistant", t, {
			time: { created: t },
			model: { id: "m", providerID: "opencode-go" },
			outcome: "failed",
			error: {
				type: "provider.go-limit",
				message: `OpenCode Go ${period} usage limit reached. See https://example.test/x`,
				status: 429,
				retryAfterMs: 2 * DAY,
			},
		});
	const answer = (t: number, provider = "opencode-go") =>
		add("assistant", t, {
			time: { created: t, completed: t },
			model: { id: "m", providerID: provider },
			finish: "stop",
			content: [],
		});
	return { db, add, stop, answer };
}

describe("reading OpenCode's database", () => {
	test("new stops and answers since the cursor; read-only; nothing twice", () => {
		const path = join(dir, "opencode", "opencode.db");
		const oc = opencodeDb(path);
		oc.stop(NOW - 20 * DAY); // before the first read's window
		oc.answer(NOW - 2 * HOUR);
		oc.stop(NOW - HOUR);
		oc.add("user", NOW - 30 * MIN, { text: "hi" });
		const first = readOpencodeLimits(path, null, NOW, 8 * DAY);
		expect(first.limits).toHaveLength(1);
		expect(first.limits[0]).toMatchObject({
			harness: "opencode",
			account: "opencode-go",
			window: "weekly",
			reached: true,
			at: NOW - HOUR,
			resetsAt: NOW - HOUR + 2 * DAY,
		});
		expect(JSON.stringify(first.limits)).not.toContain("example.test");
		expect(first.answered.get("opencode\0opencode-go")).toBe(NOW - 2 * HOUR);
		expect(first.cursor).toBe(NOW - 30 * MIN);

		const again = readOpencodeLimits(path, first.cursor, NOW, 8 * DAY);
		expect(again.limits).toEqual([]);
		expect(again.answered.size).toBe(0);

		oc.answer(NOW - 10 * MIN);
		const later = readOpencodeLimits(path, first.cursor, NOW, 8 * DAY);
		expect(later.answered.get("opencode\0opencode-go")).toBe(NOW - 10 * MIN);
		expect(later.cursor).toBe(NOW - 10 * MIN);
		oc.db.close();
	});

	test("no database, or an older OpenCode without session_message: nothing", () => {
		const missing = readOpencodeLimits(join(dir, "none.db"), null, NOW, DAY);
		expect(missing.limits).toEqual([]);
		expect(missing.cursor).toBeNull();
		const old = join(dir, "old.db");
		const db = new DatabaseSync(old);
		db.exec("CREATE TABLE message (id TEXT, data TEXT)");
		db.close();
		expect(readOpencodeLimits(old, 7, NOW, DAY)).toMatchObject({
			limits: [],
			cursor: 7,
		});
	});
});

test("a turn's row written first and its error later is still read", () => {
	const path = join(dir, "opencode", "opencode.db");
	const oc = opencodeDb(path);
	oc.answer(NOW - 3 * HOUR);
	// OpenCode adds the assistant row when the turn starts…
	oc.add("assistant", NOW - 2 * HOUR, {
		time: { created: NOW - 2 * HOUR },
		model: { id: "m", providerID: "opencode-go" },
	});
	const first = readOpencodeLimits(path, null, NOW, 8 * DAY);
	expect(first.limits).toEqual([]);
	// …and writes the error into it when the turn fails.
	const t = NOW - HOUR;
	oc.db
		.prepare(
			"UPDATE session_message SET time_updated = ?, data = ? WHERE seq = 2",
		)
		.run(
			t,
			JSON.stringify({
				time: { created: NOW - 2 * HOUR },
				model: { id: "m", providerID: "opencode-go" },
				error: {
					type: "provider.go-limit",
					message: "OpenCode Go weekly usage limit reached.",
					retryAfterMs: DAY,
				},
			}),
		);
	const later = readOpencodeLimits(path, first.cursor, NOW, 8 * DAY);
	expect(later.limits).toHaveLength(1);
	expect(later.limits[0]).toMatchObject({ window: "weekly", reached: true });
	expect(later.cursor).toBe(t);
	oc.db.close();
});

describe("the scanner", () => {
	let store: Store;
	let usage: Usage;

	beforeEach(() => {
		store = new Store(join(dir, "pulsar.db"));
		usage = new Usage(store, { roots: () => rootsIn(dir) });
	});

	afterEach(() => store.close());

	const writeClaude = (state: object) => {
		mkdirSync(join(dir, "claude"), { recursive: true });
		writeFileSync(join(dir, "claude", ".claude.json"), JSON.stringify(state));
	};

	test("shows Claude Code's percentages and OpenCode's stop until it answers", async () => {
		writeClaude(claudeState({ fetchedAt: NOW - 5 * MIN, five: 30, week: 85 }));
		const oc = opencodeDb(join(dir, "opencode", "opencode.db"));
		oc.answer(NOW - 3 * HOUR);
		oc.stop(NOW - HOUR, "monthly");
		let stored = 0;
		usage.scanner.onStored = () => stored++;
		await usage.scanner.scan(NOW);
		expect(stored).toBe(1);
		const local = usage.limits.local(NOW);
		expect(
			local.map((l) => `${l.harness} ${l.label} ${l.usedPercent}`),
		).toEqual(["claude 5-hour 30", "claude Weekly 85", "opencode Monthly 100"]);
		expect(usage.limits.forHarness("opencode", NOW)).toHaveLength(1);
		// 85% passes the 80% threshold; the stop is a reached limit.
		expect(
			usage.limits.check(local, NOW).map((w) => `${w.harness} ${w.level}`),
		).toEqual(["claude 80", "opencode 100"]);

		// Nothing new: no store, no change.
		await usage.scanner.scan(NOW + MIN);
		expect(stored).toBe(1);

		// OpenCode answers again (extra usage): the stop is over.
		oc.answer(NOW - 10 * MIN);
		await usage.scanner.scan(NOW + 2 * MIN);
		expect(stored).toBe(2);
		expect(usage.limits.forHarness("opencode", NOW)).toEqual([]);
		oc.db.close();
	});

	test("an old Claude Code reading shows on Usage but not in the session header", async () => {
		writeClaude(claudeState({ fetchedAt: NOW - 2 * DAY, week: 90 }));
		await usage.scanner.scan(NOW);
		expect(usage.limits.local(NOW)).toHaveLength(1);
		expect(usage.limits.forHarness("claude", NOW)).toEqual([]);
		// Too old to warn.
		expect(usage.limits.check(usage.limits.local(NOW), NOW)).toEqual([]);
	});

	test("a newer /usage replaces the reading", async () => {
		writeClaude(claudeState({ fetchedAt: NOW - 30 * MIN, week: 50 }));
		const path = join(dir, "claude", ".claude.json");
		utimesSync(path, 100, 100);
		await usage.scanner.scan(NOW);
		writeClaude(claudeState({ fetchedAt: NOW - 10 * MIN, week: 60 }));
		utimesSync(path, 101, 101);
		await usage.scanner.scan(NOW + MIN);
		const [l] = usage.limits.local(NOW);
		expect(l?.usedPercent).toBe(60);
		expect(usage.limits.local(NOW)).toHaveLength(1);
	});

	test("asks OpenCode's server at most every 5 minutes, only while it runs, slower after failures", async () => {
		const answers: OpencodeUsageAnswer[] = [];
		let asked = 0;
		const ask = async (): Promise<OpencodeUsageAnswer> => {
			asked++;
			return answers.shift() ?? { running: false };
		};
		store.close();
		store = new Store(join(dir, "pulsar2.db"));
		usage = new Usage(store, {
			roots: () => ({ ...rootsIn(dir), opencodeUsage: ask }),
		});
		const go = (weekly: number) => ({
			running: true as const,
			ok: true as const,
			data: {
				go: {
					rolling: { percent: 10, limited: false, resetsAt: NOW + HOUR },
					weekly: { percent: weekly, limited: false, resetsAt: NOW + DAY },
					monthly: { percent: 20, limited: false, resetsAt: NOW + 9 * DAY },
				},
			},
		});
		// Not running: asked again on the next scan.
		await usage.scanner.scan(NOW);
		await usage.scanner.scan(NOW + MIN);
		expect(asked).toBe(2);
		answers.push(go(81));
		await usage.scanner.scan(NOW + 2 * MIN);
		expect(asked).toBe(3);
		const week = usage.limits
			.local(NOW + 2 * MIN)
			.find((l) => l.harness === "opencode" && l.window === "weekly");
		expect(week).toMatchObject({ usedPercent: 81, plan: "Go" });
		// Its time is when the server answered (the scan's time, plus how long it took).
		expect(week!.at - (NOW + 2 * MIN)).toBeLessThan(1000);
		expect(usage.limits.forHarness("opencode", NOW + 2 * MIN)).toHaveLength(3);
		// Within 5 minutes: not asked.
		await usage.scanner.scan(NOW + 6 * MIN);
		expect(asked).toBe(3);
		// A failure waits 5, then 10 minutes.
		answers.push({ running: true, ok: false }, { running: true, ok: false });
		await usage.scanner.scan(NOW + 7 * MIN + 1000);
		expect(asked).toBe(4);
		await usage.scanner.scan(NOW + 11 * MIN);
		expect(asked).toBe(4);
		await usage.scanner.scan(NOW + 12 * MIN + 2000);
		expect(asked).toBe(5);
		await usage.scanner.scan(NOW + 21 * MIN);
		expect(asked).toBe(5);
		// Back to every 5 minutes after it answers.
		answers.push(go(90));
		await usage.scanner.scan(NOW + 22 * MIN + 3000);
		expect(asked).toBe(6);
		// A restart (a new scanner on the same database) does not ask early.
		const again = new Usage(store, {
			roots: () => ({ ...rootsIn(dir), opencodeUsage: ask }),
		});
		await again.scanner.scan(NOW + 23 * MIN);
		expect(asked).toBe(6);
		await again.scanner.scan(NOW + 27 * MIN + 4000);
		expect(asked).toBe(7);
	});

	test("an answer without OpenCode Go waits longer each time", async () => {
		using _clock = spyOn(Date, "now").mockReturnValue(NOW);
		let asked = 0;
		store.close();
		store = new Store(join(dir, "pulsar4.db"));
		usage = new Usage(store, {
			roots: () => ({
				...rootsIn(dir),
				opencodeUsage: async () => {
					asked++;
					return { running: true, ok: true, data: null };
				},
			}),
		});
		for (const m of [0, 4, 6, 14, 16, 34, 36])
			await usage.scanner.scan(NOW + m * MIN);
		// Asked at 0, then after 5, 10 and 20 minutes.
		expect(asked).toBe(4);
		expect(usage.limits.local(NOW)).toEqual([]);
	});

	test("a hard stop newer than the server's last reading shows as reached", async () => {
		let answer: OpencodeUsageAnswer = {
			running: true,
			ok: true,
			data: {
				go: {
					rolling: { percent: 10, limited: false, resetsAt: NOW + HOUR },
					weekly: { percent: 97, limited: false, resetsAt: NOW + DAY },
					monthly: { percent: 50, limited: false, resetsAt: NOW + 9 * DAY },
				},
			},
		};
		store.close();
		store = new Store(join(dir, "pulsar3.db"));
		usage = new Usage(store, {
			roots: () => ({ ...rootsIn(dir), opencodeUsage: async () => answer }),
		});
		await usage.scanner.scan(NOW - 2 * HOUR);
		answer = { running: false };
		const oc = opencodeDb(join(dir, "opencode", "opencode.db"));
		oc.stop(NOW - HOUR, "weekly");
		await usage.scanner.scan(NOW);
		const week = usage.limits
			.local(NOW)
			.filter((l) => l.harness === "opencode" && l.window === "weekly");
		expect(week).toHaveLength(1);
		expect(week[0]).toMatchObject({ reached: true, at: NOW - HOUR });
		oc.db.close();
	});

	test("reads Antigravity quota buckets and polls with backoff", async () => {
		const sample = {
			command: {
				name: "usage",
				data: {
					groups: [
						{
							name: "Gemini Models",
							buckets: [
								{
									id: "gemini-weekly",
									name: "Weekly Limit Remaining",
									window: "weekly",
									remaining_fraction: 0.103,
									reset_time: new Date(NOW + 2 * DAY).toISOString(),
								},
								{
									id: "gemini-5h",
									name: "Five Hour Limit Remaining",
									window: "5h",
									remaining_fraction: 0,
									reset_time: new Date(NOW + 2 * HOUR).toISOString(),
								},
							],
						},
						{
							name: "Claude and GPT models",
							buckets: [
								{
									id: "3p-weekly",
									name: "Weekly Limit Remaining",
									window: "weekly",
									remaining_fraction: 1,
									reset_time: "1970-01-01T00:00:00Z",
								},
							],
						},
					],
				},
			},
		};
		const parsed = antigravityUsageLimits(sample, NOW);
		expect(parsed).toEqual([
			{
				harness: "antigravity",
				account: "gemini",
				window: "gemini-weekly",
				label: "Weekly",
				usedPercent: 89.7,
				reached: false,
				resetsAt: expect.any(Number),
				at: NOW,
				plan: "Gemini Models",
			},
			{
				harness: "antigravity",
				account: "gemini",
				window: "gemini-5h",
				label: "5-hour",
				usedPercent: 100,
				reached: true,
				resetsAt: expect.any(Number),
				at: NOW,
				plan: "Gemini Models",
			},
			{
				harness: "antigravity",
				account: "claude-and-gpt-models",
				window: "3p-weekly",
				label: "Weekly",
				usedPercent: 0,
				reached: false,
				resetsAt: null,
				at: NOW,
				plan: "Claude and GPT models",
			},
		]);

		let asked = 0;
		const answers: AntigravityUsageAnswer[] = [
			{ available: true, ok: true, data: sample },
			{ available: true, ok: false },
		];
		store.close();
		store = new Store(join(dir, "pulsar-agy-limits.db"));
		usage = new Usage(store, {
			roots: () => ({
				...rootsIn(dir),
				antigravityUsage: async () => {
					asked++;
					return answers.shift() ?? { available: false };
				},
			}),
		});
		await usage.scanner.scan(NOW);
		expect(asked).toBe(1);
		expect(usage.limits.forHarness("antigravity", NOW)).toHaveLength(3);
		await usage.scanner.scan(NOW + 2 * MIN);
		expect(asked).toBe(1);
		await usage.scanner.scan(NOW + 6 * MIN);
		expect(asked).toBe(2);
	});
});
