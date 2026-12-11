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

/**
 * Usage across the pool on an in-process fake tailnet: the viewer sums its
 * own tokens and the home node's (asked as the user), prices them with its
 * own table, and reads a remote agent's usage through its home node.
 */

setDefaultTimeout(20_000);

const THREAD = "01a1f571-f1a7-7a12-a14d-b85976acaa63";
const HOUR = 3_600_000;
const T = Math.floor((Date.now() - 2 * HOUR) / HOUR) * HOUR + 60_000;
const RESET = Math.floor((Date.now() + 72 * HOUR) / 1000) * 1000;

const {
	tailnet,
	startNode: startFed,
	stopAll,
	discoverAll,
	api,
} = createFedHarness("usage-fed");
const startNode = (name: string) =>
	startFed(name, {
		service: (dir) => ({
			usage: { roots: () => rootsIn(dir), scan: false },
		}),
	});

const enc = encodeURIComponent;
let home: Node;
let viewer: Node;
let address: string;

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
	test("GET /usage sums every machine and prices it on the viewing node", async () => {
		const r = await api<UsageReport>("viewer", "/usage?period=7d&tz=0");
		expect(r.status).toBe(200);
		expect(r.body.machines.map((m) => [m.name, m.error])).toEqual([
			["viewer", null],
			["home", null],
		]);
		const byMachine = Object.fromEntries(
			r.body.rows.map((x) => [x.machine, x]),
		);
		expect(byMachine[home.service.machineId]).toMatchObject({
			harness: "codex",
			model: "claude-sonnet-5-5",
			input: 1_000_000,
		});
		expect(byMachine[home.service.machineId]!.cost).toBeCloseTo(2, 6);
		expect(byMachine[viewer.service.machineId]!.cost).toBeCloseTo(4, 6);
		expect(r.body.sessions).toContainEqual({
			machine: home.service.machineId,
			harness: "codex",
			count: 1,
		});
		expect(r.body.bucket).toBe("day");
	});

	test("a price edited on the viewer applies to the home node's tokens", async () => {
		const put = await api<{ prices: unknown[] }>("viewer", "/usage/prices", {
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
		const r = await api<UsageReport>("viewer", "/usage?period=24h");
		const row = r.body.rows.find((x) => x.machine === home.service.machineId);
		expect(row!.cost).toBeCloseTo(3, 6);
		expect(r.body.bucket).toBe("hour");
		const bad = await api("viewer", "/usage/prices", {
			method: "PUT",
			body: JSON.stringify({ model: "x", price: { input: -1 } }),
		});
		expect(bad.status).toBe(400);
		await api("viewer", "/usage/prices", {
			method: "PUT",
			body: JSON.stringify({ model: "claude-sonnet-5-5", price: null }),
		});
	});

	test("a remote agent's usage and context come from its home node", async () => {
		const r = await api<AgentUsage>("viewer", `/agents/${enc(address)}/usage`);
		expect(r.status).toBe(200);
		expect(r.body.agent).toBe(address);
		expect(r.body.tokens.input).toBe(1_000_000);
		expect(r.body.cost).toBeCloseTo(2, 6);
		expect(r.body.context).toEqual({ used: 1_000_000, window: 200_000 });
	});

	test("an archived peer session loads usage through its home node without a registry row", async () => {
		const id = "codex:archived-usage";
		const current = home.service.registry.get(`codex:${THREAD}`)!;
		new SessionHistory(home.store, home.name).remember({
			...current,
			id,
			sessionId: "archived-usage",
		});
		home.store.db
			.prepare(
				"INSERT INTO usage_hourly (hour,harness,model,project,session,input,records) VALUES (?,?,?,?,?,?,?)",
			)
			.run(1, "codex", "claude-sonnet-5-5", "api", "archived-usage", 10, 1);
		const archived = `${home.service.machineId}/${id}`;
		expect(viewer.service.registry.find(archived)).toBeUndefined();
		expect(home.service.registry.get(id)).toBeUndefined();
		const result = await api<AgentUsage>(
			"viewer",
			`/agents/${enc(archived)}/usage`,
		);
		expect(result.status).toBe(200);
		expect(result.body).toMatchObject({
			agent: archived,
			tokens: { input: 10, records: 1 },
		});
	});

	test("a home node's plan limits show on the viewer, warn there once, and reach the agent's header", async () => {
		const r = await api<UsageReport>("viewer", "/usage?period=24h");
		expect(r.body.limits).toEqual([
			expect.objectContaining({
				machine: home.service.machineId,
				harness: "codex",
				label: "Weekly",
				usedPercent: 88,
				resetsAt: RESET,
			}),
		]);
		const a = await api<AgentUsage>("viewer", `/agents/${enc(address)}/usage`);
		expect(a.body.limits?.[0]?.usedPercent).toBe(88);
		const seen: unknown[] = [];
		const off = viewer.service.events.on("limit", (w) => seen.push(w));
		await viewer.service.warnLimits(true);
		await viewer.service.warnLimits(true);
		off();
		expect(seen).toEqual([
			expect.objectContaining({ harness: "codex", level: 80, reached: false }),
		]);
		const view = await api<UsageLimits>("viewer", "/usage/limits");
		expect(view.body.limits.map((l) => l.machine)).toEqual([
			home.service.machineId,
		]);
		expect(view.body.settings).toEqual({ enabled: true, thresholds: [80, 95] });
	});

	test("PUT /usage/limits saves the thresholds; bad ones are refused", async () => {
		const ok = await api<UsageLimits>("viewer", "/usage/limits", {
			method: "PUT",
			body: JSON.stringify({ enabled: false, thresholds: [90, 70] }),
		});
		expect(ok.status).toBe(200);
		expect(ok.body.settings).toEqual({ enabled: false, thresholds: [70, 90] });
		for (const body of [{ thresholds: [] }, { thresholds: [100] }, { x: 1 }]) {
			const bad = await api("viewer", "/usage/limits", {
				method: "PUT",
				body: JSON.stringify(body),
			});
			expect(bad.status).toBe(400);
		}
		await api("viewer", "/usage/limits", {
			method: "PUT",
			body: JSON.stringify({ enabled: true, thresholds: [80, 95] }),
		});
	});

	test("bad periods are refused", async () => {
		const r = await api("viewer", "/usage?period=1y");
		expect(r.status).toBe(400);
	});
});

describe("remote usage errors", () => {
	const machine = (link: string, reason?: string) => ({
		machineId: "m9",
		name: "old",
		link,
		agents: 0,
		...(reason ? { reason } : {}),
	});

	test("an offline machine is listed with its reason, without asking it", async () => {
		const fed = {
			machines: () => [machine("offline", "asleep 14m")],
			act: async () => {
				throw new Error("must not ask");
			},
		} as unknown as Federation;
		expect(await new RemoteUsage(fed).usage("7d", 0)).toEqual([
			{ machineId: "m9", name: "old", usage: null, error: "asleep 14m" },
		]);
	});

	test("an older node that does not know the op asks for an upgrade", async () => {
		const fed = {
			machines: () => [machine("tailnet")],
			act: async () => {
				throw new RpcError("unsupported", "unknown action usage.rows");
			},
		} as unknown as Federation;
		const [r] = await new RemoteUsage(fed).usage("7d", 0);
		expect(r!.error).toBe("upgrade pulsar on old");
	});
});

test("usage preserves cache writes without a lifetime across the mesh", async () => {
	const sessionId = "ses_mesh_untimed";
	const agent = home.service.registry.upsert({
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
		const perAgent = await api<AgentUsage>(
			"viewer",
			`/agents/${enc(addr)}/usage`,
		);
		expect(perAgent.status).toBe(200);
		expect(perAgent.body).toMatchObject({
			tokens: { cacheWriteUnspecified: 9, cacheWrite5m: 0, cacheWrite1h: 0 },
			cost: null,
		});
		const report = await api<UsageReport>("viewer", "/usage?period=7d&tz=0");
		expect(report.body.rows.find((r) => r.harness === "kilo")).toMatchObject({
			cacheWriteUnspecified: 9,
			cacheWrite5m: 0,
			cacheWrite1h: 0,
			cost: null,
		});
	} finally {
		home.store.db
			.prepare("DELETE FROM usage_hourly WHERE session=?")
			.run(sessionId);
	}
});
