import {
	afterAll,
	beforeAll,
	describe,
	expect,
	setDefaultTimeout,
	test,
} from "bun:test";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import type { Federation } from "../src/federation/index.ts";
import { RemoteUsage } from "../src/federation/usage.ts";
import type { AgentUsage, UsageLimits, UsageReport } from "../src/http/wire.ts";
import { RpcError } from "../src/rpc.ts";
import { SessionHistory } from "../src/service/session-history.ts";
import { storeAcpTurnUsage } from "../src/usage/acp-turn.ts";
import { createFedHarness, type FedNode as Node } from "./fed-harness.ts";
import { until } from "./helpers.ts";
import {
	claudeLine,
	codexLimitLine,
	codexLines,
	rootsIn,
	write,
} from "./usage-fixtures.ts";

setDefaultTimeout(20_000);
const THREAD = "01a1f571-f1a7-7a12-a14d-b85976acaa63",
	HOUR = 3_600_000,
	T = Math.floor((Date.now() - 2 * HOUR) / HOUR) * HOUR + 60_000,
	RESET = Math.floor((Date.now() + 72 * HOUR) / 1000) * 1000,
	{
		tailnet,
		startNode: startFed,
		stopAll,
		discoverAll,
		api,
	} = createFedHarness("usage-fed"),
	startNode = (name: string) =>
		startFed(name, {
			service: (dir) => ({ usage: { roots: () => rootsIn(dir), scan: false } }),
		}),
	enc = encodeURIComponent;
let home: Node, viewer: Node, address: string;

beforeAll(async () => {
	tailnet.add("phone");
	home = await startNode("home");
	viewer = await startNode("viewer");
	const day = new Date(T).toISOString().slice(0, 10).split("-");
	write(
		join(home.dir, "codex", "sessions", ...day, `rollout-x-${THREAD}.jsonl`),
		[
			...codexLines(T, "claude-sonnet-5-5", [[1_000_000, 0, 0]], 200_000),
			codexLimitLine({ t: Date.now() - 60_000, used: 88, resetsAt: RESET }),
		],
	);
	write(join(viewer.dir, "claude", "projects", "-w", "v1.jsonl"), [
		claudeLine({ id: "msg_v", t: T, input: 1_000_000, output: 0 }),
	]);
	await home.service.usage.scanner.scan();
	await viewer.service.usage.scanner.scan();
	const agent = home.service.registry.upsert({
		harness: "codex",
		sessionId: THREAD,
		pid: null,
		cwd: "/work/api",
		project: "api",
		branch: "main",
		tags: [],
		name: "api",
		meta: {},
		registered: false,
		status: "busy",
	});
	await discoverAll();
	address = `${home.service.machineId}/${agent.id}`;
	await until(() => Boolean(viewer.service.registry.find(address)), 5000);
});
afterAll(stopAll);

describe("usage across the pool", () => {
	test("GET /usage sums machines, respects viewer price edits & rejects bad periods", async () => {
		const r = await api<UsageReport>("viewer", "/usage?period=7d&tz=0"),
			byM = Object.fromEntries(r.body.rows.map((x) => [x.machine, x]));
		expect([
			r.status,
			r.body.bucket,
			r.body.machines.map((m) => [m.name, m.error]),
		]).toEqual([
			200,
			"day",
			[
				["viewer", null],
				["home", null],
			],
		]);
		expect(byM[home.service.machineId]).toMatchObject({
			harness: "codex",
			model: "claude-sonnet-5-5",
			input: 1_000_000,
		});
		expect(byM[home.service.machineId]!.cost).toBeCloseTo(2, 6);
		expect(byM[viewer.service.machineId]!.cost).toBeCloseTo(4, 6);

		const put = await api("viewer", "/usage/prices", {
			method: "PUT",
			body: JSON.stringify({
				model: "claude-sonnet-5-5",
				price: {
					input: 3,
					output: 0,
					cacheRead: 0,
					cacheWrite5m: 0,
					cacheWrite1h: 0,
				},
			}),
		});
		expect(put.status).toBe(200);
		expect(
			(await api<UsageReport>("viewer", "/usage?period=24h")).body.rows.find(
				(x) => x.machine === home.service.machineId,
			)!.cost,
		).toBeCloseTo(3, 6);
		expect([
			(
				await api("viewer", "/usage/prices", {
					method: "PUT",
					body: '{"model":"x","price":{"input":-1}}',
				})
			).status,
			(await api("viewer", "/usage?period=1y")).status,
		]).toEqual([400, 400]);
		await api("viewer", "/usage/prices", {
			method: "PUT",
			body: '{"model":"claude-sonnet-5-5","price":null}',
		});
	});

	test("remote live/archived usage, limits, remote errors & cacheWriteUnspecified", async () => {
		const r = await api<AgentUsage>("viewer", `/agents/${enc(address)}/usage`);
		expect([r.status, r.body.tokens.input, r.body.context]).toEqual([
			200,
			1_000_000,
			{ used: 1_000_000, window: 200_000 },
		]);
		expect(r.body.cost).toBeCloseTo(2, 6);

		const id = "codex:archived-usage",
			archived = `${home.service.machineId}/${id}`;
		new SessionHistory(home.store, home.name).remember({
			...home.service.registry.get(`codex:${THREAD}`)!,
			id,
			sessionId: "archived-usage",
		});
		home.store.db
			.prepare(
				"INSERT INTO usage_hourly (hour,harness,model,project,session,input,records) VALUES (?,?,?,?,?,?,?)",
			)
			.run(1, "codex", "claude-sonnet-5-5", "api", "archived-usage", 10, 1);
		const res = await api<AgentUsage>(
			"viewer",
			`/agents/${enc(archived)}/usage`,
		);
		expect(res.status).toBe(200);
		expect(res.body).toMatchObject({
			agent: archived,
			tokens: { input: 10, records: 1 },
		});

		expect(
			(await api<UsageReport>("viewer", "/usage?period=24h")).body.limits,
		).toEqual([
			expect.objectContaining({
				machine: home.service.machineId,
				harness: "codex",
				label: "Weekly",
				usedPercent: 88,
				resetsAt: RESET,
			}),
		]);
		expect(r.body.limits?.[0]?.usedPercent).toBe(88);
		const seen: unknown[] = [],
			off = viewer.service.events.on("limit", (w) => seen.push(w));
		await viewer.service.warnLimits(true);
		await viewer.service.warnLimits(true);
		off();
		expect(seen).toEqual([
			expect.objectContaining({ harness: "codex", level: 80, reached: false }),
		]);
		const view = await api<UsageLimits>("viewer", "/usage/limits"),
			ok = await api<UsageLimits>("viewer", "/usage/limits", {
				method: "PUT",
				body: JSON.stringify({ enabled: false, thresholds: [90, 70] }),
			});
		expect([
			view.body.limits.map((l) => l.machine),
			view.body.settings,
			ok.body.settings,
			(
				await api("viewer", "/usage/limits", {
					method: "PUT",
					body: '{"thresholds":[]}',
				})
			).status,
		]).toEqual([
			[home.service.machineId],
			{ enabled: true, thresholds: [80, 95] },
			{ enabled: false, thresholds: [70, 90] },
			400,
		]);
		await api("viewer", "/usage/limits", {
			method: "PUT",
			body: '{"enabled":true,"thresholds":[80,95]}',
		});

		const m = (link: string, reason?: string) => ({
			machineId: "m9",
			name: "old",
			link,
			agents: 0,
			...(reason ? { reason } : {}),
		});
		expect([
			await new RemoteUsage({
				machines: () => [m("offline", "asleep 14m")],
				act: async () => {
					throw new Error("must not ask");
				},
			} as unknown as Federation).usage("7d", 0),
			await new RemoteUsage({
				machines: () => [m("tailnet")],
				act: async () => {
					throw new RpcError("unsupported", "unknown action usage.rows");
				},
			} as unknown as Federation).usage("7d", 0),
		]).toEqual([
			[{ machineId: "m9", name: "old", usage: null, error: "asleep 14m" }],
			[
				{
					machineId: "m9",
					name: "old",
					usage: null,
					error: "upgrade pulsar on old",
				},
			],
		]);

		const sessionId = "ses_mesh_untimed",
			agent = home.service.registry.upsert({
				harness: "kilo",
				sessionId,
				pid: null,
				cwd: "/work/cache",
				project: "cache",
				branch: null,
				tags: [],
				name: "cache",
				meta: { acp: "1" },
				registered: false,
			});
		try {
			expect(
				storeAcpTurnUsage(
					home.store,
					{ harness: "kilo", sessionId, project: agent.project },
					{
						id: randomUUID(),
						at: T,
						usage: {
							inputTokens: 23,
							outputTokens: 4,
							cachedReadTokens: 5,
							cachedWriteTokens: 9,
							totalTokens: 41,
						},
					},
				),
			).toBe(true);
			const addr = `${home.service.machineId}/${agent.id}`;
			expect(
				(await api<AgentUsage>("viewer", `/agents/${enc(addr)}/usage`)).body,
			).toMatchObject({
				tokens: { cacheWriteUnspecified: 9, cacheWrite5m: 0, cacheWrite1h: 0 },
				cost: null,
			});
			expect(
				(
					await api<UsageReport>("viewer", "/usage?period=7d&tz=0")
				).body.rows.find((row) => row.harness === "kilo"),
			).toMatchObject({ cacheWriteUnspecified: 9, cost: null });
		} finally {
			home.store.db
				.prepare("DELETE FROM usage_hourly WHERE session=?")
				.run(sessionId);
		}
	});
});
