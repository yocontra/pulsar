import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { appendFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { LimitState } from "../src/http/wire.ts";
import { Store } from "../src/store.ts";
import { EventHub } from "../src/transport/events.ts";
import type { Agent } from "../src/types.ts";
import { Usage } from "../src/usage/index.ts";
import {
	Limits,
	limitMatchesModel,
	limitsOf,
	saveLimits,
} from "../src/usage/limits.ts";
import { parseLine } from "../src/usage/parse.ts";
import { createServiceRig } from "./http-harness.ts";
import { browser, decrypt } from "./push-crypto.ts";
import {
	claudeLimitLine,
	claudeLine,
	codexLimitLine,
	codexLines,
	piLimitLine,
	rootsIn,
	write,
} from "./usage-fixtures.ts";

const MIN = 60_000,
	HOUR = 60 * MIN,
	DAY = 24 * HOUR,
	NOW = Date.now(),
	RESET = NOW + 3 * DAY;

let dir: string, store: Store, usage: Usage;
beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "pulsar-limits-"));
	store = new Store(join(dir, "pulsar.db"));
	usage = new Usage(store, { roots: () => rootsIn(dir) });
});
afterEach(() => {
	store.close();
	rmSync(dir, { recursive: true, force: true });
});
const read = (harness: Parameters<typeof limitsOf>[0], line: string) =>
	limitsOf(harness, JSON.parse(line), line);

describe("usage limits", () => {
	test("limitsOf reads Codex/Claude/pi/omp & parseLine limit hook", () => {
		expect(
			read("codex", codexLimitLine({ t: NOW, used: 88, resetsAt: RESET }))[0],
		).toEqual({
			harness: "codex",
			account: "codex",
			window: "m10080",
			label: "Weekly",
			usedPercent: 88,
			reached: false,
			resetsAt: Math.floor(RESET / 1000) * 1000,
			at: NOW,
			plan: "pro",
		});
		expect([
			read(
				"codex",
				codexLimitLine({
					t: NOW,
					used: 60,
					resetsAt: RESET,
					secondary: { used: 99, minutes: 300, resetsAt: NOW + HOUR },
					reachedType: "rate_limit_reached",
				}),
			).map((x) => [x.label, x.reached, x.usedPercent]),
			read("claude", claudeLimitLine({ t: NOW, resetsAt: RESET }))[0]?.label,
		]).toEqual([
			[
				["Weekly", false, 60],
				["5-hour", true, 100],
			],
			"Weekly",
		]);

		for (const h of ["pi", "omp"] as const) {
			const [w] = read(h, piLimitLine({ t: NOW, retryMs: 2 * DAY }));
			expect(w).toMatchObject({
				harness: h,
				account: "example-go",
				window: "weekly",
				usedPercent: 100,
				reached: true,
				resetsAt: NOW + 2 * DAY,
			});
			expect(JSON.stringify(w)).not.toContain("example.com");
		}
		const seen: LimitState[] = [];
		expect([
			parseLine("claude", claudeLine({ id: "m1", t: NOW }), {}, (s) =>
				seen.push(s),
			)?.input,
			seen.length,
			parseLine(
				"claude",
				claudeLimitLine({ t: NOW, resetsAt: RESET }),
				{},
				(s) => seen.push(s),
			),
			seen.length,
		]).toEqual([10, 0, null, 1]);
	});

	test("scanner reads codex/claude limits & localAgent", async () => {
		const codexFile = (name: string) =>
			join(
				dir,
				"codex",
				"sessions",
				...new Date(NOW).toISOString().slice(0, 10).split("-"),
				`rollout-${name}.jsonl`,
			);
		write(codexFile("a-01a1f571-f1a7-7a12-a14d-b85976acaa63"), [
			...codexLines(NOW - HOUR, "gpt-5", [[100, 0, 10]]),
			codexLimitLine({ t: NOW - 10 * MIN, used: 86, resetsAt: RESET }),
		]);
		write(join(dir, "claude", "projects", "-w", "s1.jsonl"), [
			claudeLimitLine({ t: NOW - DAY, resetsAt: NOW + HOUR }),
			claudeLimitLine({
				t: NOW - 8 * DAY,
				resetsAt: NOW - DAY,
				type: "five_hour",
			}),
		]);
		await usage.scanner.scan(NOW);
		const ag = (harness: string) =>
			({
				id: `${harness}:s`,
				harness,
				sessionId: "s",
				cwd: "/w",
			}) as unknown as Agent;
		expect([
			usage.limits
				.local(NOW)
				.map((s) => [s.harness, s.label, s.usedPercent])
				.sort(),
			usage.local("24h", 0, NOW).limits?.length,
			(await usage.localAgent(ag("codex"))).limits?.[0]?.usedPercent,
			(await usage.localAgent(ag("claude"))).limits?.length,
		]).toEqual([
			[
				["claude", "Weekly", 100],
				["codex", "Weekly", 86],
			],
			2,
			86,
			1,
		]);
	});

	test("thresholds, stale cached Claude, SSE & push", async () => {
		const codex = (used: number, o: Partial<LimitState> = {}): LimitState => ({
				harness: "codex",
				account: "codex",
				window: "m10080",
				label: "Weekly",
				usedPercent: used,
				reached: used >= 100,
				resetsAt: RESET,
				at: NOW,
				plan: "pro",
				...o,
			}),
			levels = (l: Limits, s: LimitState[], now = NOW) =>
				l.check(s, now).map((w) => (w.reached ? "reached" : w.level)),
			l = new Limits(store);
		expect([
			levels(l, [codex(70)]),
			levels(l, [codex(82)]),
			levels(l, [codex(85)]),
			levels(l, [codex(96)]),
			levels(l, [codex(100)]),
			levels(l, [codex(100)]),
		]).toEqual([[], [80], [], [95], ["reached"], []]);
		l.setSettings({ enabled: false });
		expect(levels(l, [codex(99)])).toEqual([]);
		l.setSettings({ enabled: true, thresholds: [80, 95] });

		const cached: LimitState = {
			...codex(100, { at: NOW - 2 * HOUR }),
			harness: "claude",
			account: "",
			window: "seven_day",
			cached: true,
		};
		saveLimits(store, [cached]);
		expect([
			l.local(NOW).some((x) => x.cached),
			l.forHarness("claude", NOW),
			levels(l, [cached]),
			levels(l, [{ ...cached, at: NOW }]),
		]).toEqual([true, [], [], ["reached"]]);

		let pushNow = Date.UTC(2026, 0, 1, 2);
		const sent: Uint8Array[] = [],
			ua = browser(),
			file = join(
				dir,
				"codex",
				"sessions",
				...new Date(NOW).toISOString().slice(0, 10).split("-"),
				"rollout-x-01a1f571-f1a7-7a12-a14d-b85976acaa66.jsonl",
			);
		write(file, [
			codexLimitLine({ t: Date.now() - MIN, used: 40, resetsAt: RESET }),
		]);
		const sseStore = new Store(":memory:"),
			rig = createServiceRig({
				store: sseStore,
				service: {
					approvals: { probe: () => null },
					push: {
						now: () => pushNow,
						keyFile: join(dir, "vapid.json"),
						send: async (_u, init) => {
							sent.push(init.body);
							return { status: 201 };
						},
					},
					usage: { roots: () => rootsIn(dir), scan: true, intervalMs: 40 },
				},
			}),
			hub = new EventHub(rig.service, { coalesceMs: 600_000 });
		rig.service.start();
		hub.start();
		try {
			rig.service.push.subscribe(
				{ kind: "human", login: "me@x", node: "phone" },
				{ endpoint: "https://web.push.apple.com/lim", keys: ua.keys },
			);
			rig.service.push.settings(
				{ kind: "human", login: "me@x", node: "phone" },
				{
					endpoint: "https://web.push.apple.com/lim",
					policy: { quiet: false, categories: { limit: true } },
				},
			);
			sent.length = 0;
			const reader = hub.open("me@x", null).getReader(),
				next = async () =>
					new TextDecoder().decode((await reader.read()).value);
			await next();
			appendFileSync(
				file,
				`${codexLimitLine({ t: Date.now(), used: 82, resetsAt: RESET })}\n`,
			);
			let text = "";
			while (!text.includes("event: limit")) text += await next();
			expect(text).toContain('"level":80');
			pushNow += 180_000;
			await rig.service.push.queue.tick();
			expect(sent).toHaveLength(0);
			appendFileSync(
				file,
				`${codexLimitLine({
					t: Date.now() + 1000,
					used: 100,
					resetsAt: RESET,
					reachedType: "rate_limit_reached",
				})}\n`,
			);
			while (!text.includes('"level":100')) text += await next();
			pushNow += 180_000;
			await rig.service.push.queue.tick();
			expect(
				JSON.parse(decrypt(Buffer.from(sent[0]!), ua.priv, ua.auth).toString()),
			).toMatchObject({
				kind: "limit",
				level: 100,
				reached: true,
				title: "Codex hit its weekly limit",
				tag: "limit:codex:Weekly",
			});
			await reader.cancel();
		} finally {
			hub.stop();
			rig.close();
			sseStore.close();
		}
	});

	test("model-aware quota filtering for Antigravity and Claude", async () => {
		const limits: LimitState[] = [
			{
				harness: "antigravity",
				account: "gemini",
				window: "gemini-weekly",
				label: "Weekly",
				usedPercent: 1,
				reached: false,
				resetsAt: RESET,
				at: NOW,
				plan: "Gemini Models",
			},
			{
				harness: "antigravity",
				account: "claude-and-gpt-models",
				window: "3p-weekly",
				label: "Weekly",
				usedPercent: 100,
				reached: true,
				resetsAt: RESET,
				at: NOW,
				plan: "Claude and GPT models",
			},
			{
				harness: "claude",
				account: "",
				window: "seven_day",
				label: "Weekly",
				usedPercent: 50,
				reached: false,
				resetsAt: RESET,
				at: NOW,
				plan: "Ultra",
			},
			{
				harness: "claude",
				account: "",
				window: "seven_day_opus",
				label: "Weekly (opus)",
				usedPercent: 100,
				reached: true,
				resetsAt: RESET,
				at: NOW,
				plan: "Ultra",
			},
			{
				harness: "claude",
				account: "",
				window: "seven_day_sonnet",
				label: "Weekly (sonnet)",
				usedPercent: 20,
				reached: false,
				resetsAt: RESET,
				at: NOW,
				plan: "Ultra",
			},
		];
		saveLimits(store, limits);
		const l = new Limits(store);

		expect(
			l.forHarness("antigravity", NOW, "gemini-4-neon").map((x) => x.window),
		).toEqual(["gemini-weekly"]);
		expect(
			l
				.forHarness("antigravity", NOW, "Orchestrator (Neon)")
				.map((x) => x.window),
		).toEqual(["gemini-weekly"]);
		expect(
			l
				.forHarness("antigravity", NOW, "claude-opus-5-5-high")
				.map((x) => x.window),
		).toEqual(["3p-weekly"]);
		expect(
			l
				.forHarness("antigravity", NOW, "claude-sonnet-5-5-medium")
				.map((x) => x.window),
		).toEqual(["3p-weekly"]);
		expect(l.forHarness("antigravity", NOW, null)).toHaveLength(2);

		expect(
			l
				.forHarness("claude", NOW, "claude-sonnet-5-5")
				.map((x) => x.window)
				.sort(),
		).toEqual(["seven_day", "seven_day_sonnet"]);
		expect(
			l
				.forHarness("claude", NOW, "claude-opus-5-5")
				.map((x) => x.window)
				.sort(),
		).toEqual(["seven_day", "seven_day_opus"]);

		expect(
			limitMatchesModel(
				{
					harness: "antigravity",
					account: "claude-opus",
					window: "opus-weekly",
					label: "Weekly",
					usedPercent: 100,
					reached: true,
					resetsAt: RESET,
					at: NOW,
					plan: "Claude Opus",
				},
				"claude-sonnet-5-5",
			),
		).toBe(false);

		const agyAgent = {
			id: "antigravity:s1",
			harness: "antigravity",
			sessionId: "s1",
			cwd: "/w",
			model: "gemini-4-neon",
			meta: {},
		} as unknown as Agent;
		expect(
			(await usage.localAgent(agyAgent)).limits?.map((x) => x.window),
		).toEqual(["gemini-weekly"]);
		expect(
			(
				await usage.localAgent({ ...agyAgent, model: "claude-opus-5-5-high" })
			).limits?.map((x) => x.window),
		).toEqual(["3p-weekly"]);
	});
});
