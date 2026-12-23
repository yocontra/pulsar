import {
	afterEach,
	beforeEach,
	describe,
	expect,
	setDefaultTimeout,
	test,
} from "bun:test";
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import {
	claudeLimitsAction,
	configureClaudeLimits,
} from "../src/harnesses/claude-limits-setup.ts";
import { loadJsonc } from "../src/setup/jsonc.ts";
import { harnessPath, which } from "../src/setup-kit/files.ts";
import { Store } from "../src/store.ts";
import { captureClaudeStatus } from "../src/usage/claude-status.ts";
import { Usage } from "../src/usage/index.ts";
import {
	type AntigravityUsageAnswer,
	antigravityUsageLimits,
	claudeCachedLimits,
	opencodeGoLimits,
	opencodeLimit,
	readOpencodeLimits,
} from "../src/usage/limit-sources.ts";
import { rootsIn } from "./usage-fixtures.ts";

const { DatabaseSync } = createRequire(import.meta.url)(
	"node:sqlite",
) as typeof import("node:sqlite");
setDefaultTimeout(20_000);
const MIN = 60_000,
	HOUR = 60 * MIN,
	DAY = 24 * HOUR,
	NOW = Date.now();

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
				some_internal_name: win(99, DAY),
			},
		},
	};
}

test("Claude cached /usage, OpenCode Go hard stops and server meters", () => {
	const claudeOut = claudeCachedLimits(
		claudeState({ fetchedAt: NOW - HOUR, five: 41, week: 83, opus: 100 }),
	);
	expect(claudeOut).toMatchObject([
		{
			harness: "claude",
			window: "five_hour",
			label: "5-hour",
			usedPercent: 41,
			reached: false,
			cached: true,
			at: NOW - HOUR,
			plan: "Test Plan",
		},
		{
			harness: "claude",
			window: "seven_day",
			label: "Weekly",
			usedPercent: 83,
			reached: false,
			cached: true,
		},
		{
			harness: "claude",
			window: "seven_day_opus",
			label: "Weekly (opus)",
			usedPercent: 100,
			reached: true,
			cached: true,
		},
	]);
	for (const pii of ["example.test", "Example Org", "00000000"])
		expect(JSON.stringify(claudeOut)).not.toContain(pii);
	expect([
		claudeCachedLimits(null),
		opencodeLimit({
			t: NOW,
			provider: "opencode-go",
			errorType: "provider.go-limit",
			retryAfterMs: 3 * DAY,
			message: "OpenCode Go weekly usage limit reached.",
		}),
	]).toEqual([
		[],
		{
			harness: "opencode",
			account: "opencode-go",
			window: "weekly",
			label: "Weekly",
			usedPercent: 100,
			reached: true,
			resetsAt: NOW + 3 * DAY,
			at: NOW,
			plan: null,
		},
	]);

	const meter = (percent: number, limited = false, resetIn = DAY) => ({
			percent,
			limited,
			resetsAt: NOW + resetIn,
		}),
		goOut = opencodeGoLimits(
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
			},
			NOW,
		);
	expect(goOut.map((l) => [l.window, l.usedPercent, l.reached])).toEqual([
		["rolling", 37, false],
		["weekly", 82, false],
		["monthly", 100, true],
	]);
});

let dir: string;
beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "pulsar-limit-src-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function opencodeDb(path: string) {
	mkdirSync(join(path, ".."), { recursive: true });
	rmSync(path, { force: true });
	const db = new DatabaseSync(path);
	db.exec(
		"PRAGMA journal_mode = WAL; CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, type TEXT NOT NULL, seq INTEGER NOT NULL, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, data TEXT NOT NULL)",
	);
	let seq = 0;
	const add = (type: string, t: number, data: object) =>
		db
			.prepare("INSERT INTO session_message VALUES (?, 'ses_1', ?, ?, ?, ?, ?)")
			.run(`msg_${++seq}`, type, seq, t, t, JSON.stringify(data));
	return {
		db,
		add,
		stop: (t: number, period = "weekly") =>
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
			}),
		answer: (t: number) =>
			add("assistant", t, {
				time: { created: t, completed: t },
				model: { id: "m", providerID: "opencode-go" },
				finish: "stop",
				content: [],
			}),
	};
}

describe("OpenCode database & scanner limits", () => {
	let store: Store, usage: Usage;
	beforeEach(() => {
		store = new Store(join(dir, "pulsar.db"));
		usage = new Usage(store, { roots: () => rootsIn(dir) });
	});
	afterEach(() => store.close());

	test("readOpencodeLimits, scanner clear-on-answer, OpenCode Go & Antigravity backoff", async () => {
		const ocPath = join(dir, "opencode", "opencode.db"),
			oc = opencodeDb(ocPath);
		oc.stop(NOW - 20 * DAY);
		oc.answer(NOW - 2 * HOUR);
		oc.stop(NOW - HOUR, "monthly");
		oc.add("user", NOW - 30 * MIN, { text: "hi" });
		const first = readOpencodeLimits(ocPath, null, NOW, 8 * DAY);
		expect([
			first.limits[0]?.window,
			first.answered.get("opencode\0opencode-go"),
			first.cursor,
			JSON.stringify(first.limits).includes("example.test"),
		]).toEqual(["monthly", NOW - 2 * HOUR, NOW - 30 * MIN, false]);

		mkdirSync(join(dir, "claude"), { recursive: true });
		writeFileSync(
			join(dir, "claude", ".claude.json"),
			JSON.stringify(
				claudeState({ fetchedAt: NOW - 5 * MIN, five: 30, week: 85 }),
			),
		);
		let stored = 0;
		usage.scanner.onStored = () => stored++;
		await usage.scanner.scan(NOW);
		const local = usage.limits.local(NOW);
		expect([
			local.map((l) => `${l.harness} ${l.label} ${l.usedPercent}`),
			usage.limits.check(local, NOW).map((w) => `${w.harness} ${w.level}`),
		]).toEqual([
			["claude 5-hour 30", "claude Weekly 85", "opencode Monthly 100"],
			["claude 80", "opencode 100"],
		]);
		oc.answer(NOW - 10 * MIN);
		await usage.scanner.scan(NOW + 2 * MIN);
		expect([stored, usage.limits.forHarness("opencode", NOW)]).toEqual([2, []]);
		oc.db.close();

		const swapUsage = (
			dbName: string,
			extra: Partial<ReturnType<typeof rootsIn>>,
		) => {
			store.close();
			store = new Store(join(dir, dbName));
			usage = new Usage(store, {
				roots: () => ({ ...rootsIn(dir), ...extra }),
			});
		};
		swapUsage("pulsar2.db", {
			opencodeUsage: async () => ({
				running: true,
				ok: true,
				data: {
					go: {
						rolling: { percent: 10, limited: false, resetsAt: NOW + HOUR },
						weekly: { percent: 81, limited: false, resetsAt: NOW + DAY },
						monthly: { percent: 20, limited: false, resetsAt: NOW + 9 * DAY },
					},
				},
			}),
		});
		await usage.scanner.scan(NOW);
		expect(
			usage.limits.local(NOW).find((l) => l.window === "weekly"),
		).toMatchObject({ usedPercent: 81, plan: "Go" });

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
							],
						},
					],
				},
			},
		};
		expect(antigravityUsageLimits(sample, NOW)).toMatchObject([
			{
				harness: "antigravity",
				account: "gemini",
				window: "gemini-weekly",
				usedPercent: 89.7,
				reached: false,
				plan: "Gemini Models",
			},
		]);
		let agyAsked = 0;
		const agyAnswers: AntigravityUsageAnswer[] = [
			{ available: true, ok: true, data: sample },
			{ available: true, ok: false },
		];
		swapUsage("pulsar-agy-limits.db", {
			antigravityUsage: async () => {
				agyAsked++;
				return agyAnswers.shift() ?? { available: false };
			},
		});
		await usage.scanner.scan(NOW);
		expect(usage.limits.forHarness("antigravity", NOW)).toHaveLength(1);
		await usage.scanner.scan(NOW + 2 * MIN);
		await usage.scanner.scan(NOW + 6 * MIN);
		expect(agyAsked).toBe(2);
	});
});

test("Claude status line meters survive a missing /usage cache and expire at reset", async () => {
	const path = join(dir, "meter.json");
	const reset = Math.floor((NOW + HOUR) / 1000);
	const input = {
		transcript_path: "private/path",
		rate_limits: {
			five_hour: { used_percentage: 0, resets_at: reset },
			seven_day: { used_percentage: 72.5, resets_at: reset + 86400 },
			private: "secret",
		},
	};
	expect(await captureClaudeStatus(JSON.stringify(input), path, NOW)).toBe(
		"5h 0% · 7d 73%",
	);
	const saved = readFileSync(path, "utf8");
	expect(saved).not.toContain("private");
	expect(saved).not.toContain("secret");
	expect(await captureClaudeStatus("{}", path, NOW)).toBe("");
	expect(readFileSync(path, "utf8")).toBe(saved);
	const store = new Store(join(dir, "pulsar.db"));
	try {
		const usage = new Usage(store, {
			roots: () => ({ ...rootsIn(dir), claudeStatus: path }),
		});
		await usage.scanner.scan(NOW);
		const rows = usage.limits.local(NOW);
		expect(rows.map((r) => r.usedPercent)).toEqual([0, 72.5]);
		expect(usage.limits.local(reset * 1000).map((r) => r.window)).toEqual([
			"seven_day",
		]);
	} finally {
		store.close();
	}
});

test("Claude limits setup preserves other settings and custom status lines", async () => {
	await loadJsonc();
	const file = join(dir, "settings.json");
	writeFileSync(file, '{"theme":"dark"}');
	const configure = (remove = false, dry = false) =>
		configureClaudeLimits(remove, dry, file, process.execPath);
	expect(configure(false, true)).toBe(0);
	expect(readFileSync(file, "utf8")).not.toContain("statusLine");
	expect(configure()).toBe(0);
	expect(readFileSync(file, "utf8")).toContain("hook claude-limits");
	expect(configure(true)).toBe(0);
	expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ theme: "dark" });
	const custom = '{"statusLine":{"type":"command","command":"custom"}}';
	writeFileSync(file, custom);
	expect(configure()).toBe(1);
	configure(true);
	expect(readFileSync(file, "utf8")).toBe(custom);
});
test("service search path includes user-installed agy", () => {
	const bin = join(dir, ".local/bin");
	mkdirSync(bin, { recursive: true });
	const file = join(bin, process.platform === "win32" ? "agy.exe" : "agy");
	writeFileSync(file, "", { mode: 0o700 });
	const path = harnessPath(dir)
		.split(delimiter)
		.filter((p) => p.startsWith(dir))
		.join(delimiter);
	// Windows paths are case-insensitive; `which` may spell the PATHEXT suffix in caps.
	const found = which("agy", path);
	expect(process.platform === "win32" ? found?.toLowerCase() : found).toBe(
		process.platform === "win32" ? file.toLowerCase() : file,
	);
});

test("Claude status line parses ISO/float/ms resets, opus/sonnet windows, propagates plan, and claudeLimitsAction respects custom statusLine", async () => {
	await loadJsonc();
	const path = join(dir, "status-extra.json");
	const isoReset = new Date(NOW + 14 * DAY).toISOString();
	const input = {
		rate_limits: {
			five_hour: { utilization: 12.5, resets_at: (NOW + HOUR) / 1000 },
			seven_day: { used_percentage: 44, resets_at: isoReset },
			seven_day_opus: { used_percentage: 91, resets_at: NOW + 10 * DAY },
			seven_day_sonnet: { used_percentage: 20, resets_at: null },
		},
	};
	expect(await captureClaudeStatus(JSON.stringify(input), path, NOW)).toBe(
		"5h 13% · 7d 44%",
	);
	const claudeJson = join(dir, ".claude.json");
	writeFileSync(
		claudeJson,
		JSON.stringify({ oauthAccount: { planDisplayName: "Ultra" } }),
	);
	const store = new Store(join(dir, "plan.db"));
	try {
		const usage = new Usage(store, {
			roots: () => ({
				...rootsIn(dir),
				claudeState: claudeJson,
				claudeStatus: path,
			}),
		});
		await usage.scanner.scan(NOW);
		const rows = usage.limits.local(NOW);
		expect(rows.map((r) => [r.window, r.usedPercent, r.plan])).toEqual(
			expect.arrayContaining([
				["five_hour", 12.5, "Ultra"],
				["seven_day", 44, "Ultra"],
				["seven_day_opus", 91, "Ultra"],
				["seven_day_sonnet", 20, "Ultra"],
			]),
		);
	} finally {
		store.close();
	}

	const settingsFile = join(dir, "claude-action.json");
	writeFileSync(settingsFile, '{"theme":"dark"}');
	const bin = join(dir, "bin", "pulsar");
	const act = claudeLimitsAction(settingsFile, bin);
	expect(act).not.toBeNull();
	expect(act!.check!()).toBe(false);
	act!.apply();
	expect(act!.check!()).toBe(true);
	expect(JSON.parse(readFileSync(settingsFile, "utf8")).statusLine).toEqual({
		type: "command",
		command: `'${bin}' hook claude-limits`,
	});
	// Older Pulsar statusLine command is updated in-place.
	writeFileSync(
		settingsFile,
		JSON.stringify({
			statusLine: {
				type: "command",
				command: "'/old/bin/pulsar' hook claude-limits",
			},
		}),
	);
	const upgrade = claudeLimitsAction(settingsFile, bin);
	expect(upgrade).not.toBeNull();
	upgrade!.apply();
	expect(upgrade!.check!()).toBe(true);
	// Custom user statusLine is never overwritten.
	writeFileSync(
		settingsFile,
		JSON.stringify({ statusLine: { type: "command", command: "my-bar" } }),
	);
	expect(claudeLimitsAction(settingsFile, bin)).toBeNull();
});
