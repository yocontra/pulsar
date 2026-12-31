import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openFilesSource } from "../src/harnesses/pi-sessions.ts";
import { Store } from "../src/store.ts";
import type { Agent } from "../src/types.ts";
import { Usage } from "../src/usage/index.ts";
import {
	isLocalProvider,
	isLocalUrl,
	localOnlyModels,
	type Providers,
	providersFromJson,
	providersFromToml,
	providersFromYaml,
	readProviders,
} from "../src/usage/local.ts";
import { parseLine } from "../src/usage/parse.ts";
import {
	isLocalModel,
	modelName,
	priceFor,
	priceTable,
	tagLocal,
} from "../src/usage-prices.ts";
import { rootsIn, write } from "./usage-fixtures.ts";

const HOUR = 3_600_000,
	T = Math.floor((Date.now() - 2 * HOUR) / HOUR) * HOUR + 60_000,
	OMP_YAML = `providers:\n  ollama:\n    baseUrl: http://127.0.0.1:11434/v1\n    models:\n      - id: hf.co/acme/gemma-4-31B-it-GGUF:Q4_K_M\n      - id: glm-5.3-flash:cloud\n      - id: qwen3.8:27b\n  splash:\n    baseUrl: "http://127.0.0.1:8000/v1"\n    models:\n      - id: local/heretic-pure\n  hosted:\n    baseUrl: https://api.example.com/v1\n    models:\n      - id: shared-model\n`,
	psMap = (o: Record<string, string | null>): Providers =>
		new Map(
			Object.entries(o).map(([k, baseUrl]) => [k, { baseUrl, models: [] }]),
		),
	piLine = (provider: string, model: string, t = T, id = "r1") =>
		JSON.stringify({
			type: "message",
			timestamp: new Date(t).toISOString(),
			message: {
				role: "assistant",
				provider,
				model,
				responseId: id,
				usage: { input: 1000, output: 200, cacheRead: 5000, cacheWrite: 0 },
			},
		});

test("isLocalUrl, isLocalProvider, config readers & tagged $0 pricing", () => {
	for (const u of [
		"http://127.0.0.1:11434/v1",
		"http://[::1]:8000/v1",
		"http://192.168.1.20:8080",
		"http://100.101.102.103:11434",
		"http://gpu-box.tailnet-abc.ts.net:11434",
		"http://studio.local:1234/v1",
	])
		expect(isLocalUrl(u), u).toBe(true);
	for (const u of [
		"https://api.openai.com/v1",
		"http://172.32.0.1",
		"http://100.128.0.1",
		"not a url",
	])
		expect(isLocalUrl(u), u).toBe(false);

	const ps = psMap({
			splash: "http://127.0.0.1:8000/v1",
			ollama: "https://ollama.example.com",
		}),
		none: Providers = new Map(),
		ol = psMap({ ollama: "http://127.0.0.1:11434/v1" });
	expect([
		isLocalProvider("splash", "local/heretic-pure", ps),
		isLocalProvider("ollama", "qwen3.8:27b", ps),
		isLocalProvider("ollama", "m", none),
		isLocalProvider("mlx", "m", none),
		isLocalProvider("openai", "m", none),
		isLocalProvider("ollama", "glm-5.3-flash:cloud", ol),
		isLocalProvider("ollama", "qwen3.8:27b", ol),
	]).toEqual([true, false, true, true, false, false, true]);

	expect([...providersFromYaml(OMP_YAML).keys()]).toEqual([
		"ollama",
		"splash",
		"hosted",
	]);
	expect(
		providersFromJson(
			JSON.stringify({
				providers: {
					LMStudio: {
						baseUrl: "http://localhost:1234/v1",
						models: [{ id: "qwen" }, { id: 3 }],
					},
				},
			}),
		).get("lmstudio"),
	).toEqual({ baseUrl: "http://localhost:1234/v1", models: ["qwen"] });
	expect(
		providersFromToml(
			'[model_providers.box]\nbase_url="http://192.168.1.50:8080/v1"\n',
		).get("box")?.baseUrl,
	).toBe("http://192.168.1.50:8080/v1");

	const flat = providersFromYaml(
		"providers:\n  box:\n    models:\n    - id: local/x\n      name: X\n    - name: Y\n      id: local/y\n    tags:\n    - id: not-a-model\n    baseUrl: http://localhost:1/v1\n",
	);
	expect(flat.get("box")).toEqual({
		baseUrl: "http://localhost:1/v1",
		models: ["local/x", "local/y"],
	});

	const dup = providersFromYaml(
		OMP_YAML.replace("- id: shared-model", "- id: qwen3.8:27b"),
	);
	expect([...localOnlyModels(dup)].sort()).toEqual([
		"hf.co/acme/gemma-4-31B-it-GGUF:Q4_K_M",
		"local/heretic-pure",
	]);
	const tbl = priceTable({}),
		id = tagLocal("qwen3.8:27b");
	expect([
		isLocalModel(id),
		tagLocal(id),
		modelName(id),
		priceFor("qwen3.8:27b", tbl),
		priceFor(id, tbl),
	]).toEqual([
		true,
		id,
		"qwen3.8:27b",
		null,
		{ input: 0, output: 0, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0 },
	]);
});

describe("scanner & parser", () => {
	let dir: string, store: Store, usage: Usage;
	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "pulsar-usage-local-"));
		store = new Store(join(dir, "pulsar.db"));
		usage = new Usage(store, { roots: () => rootsIn(dir) });
	});
	afterEach(() => {
		store.close();
		rmSync(dir, { recursive: true, force: true });
	});

	test("pi/omp local tagging, $0 cost, readProviders, OMP PID & Codex retag", async () => {
		mkdirSync(join(dir, "omp"), { recursive: true });
		writeFileSync(join(dir, "omp", "models.yml"), OMP_YAML);
		write(join(dir, "omp", "sessions", "-w", "1_a.jsonl"), [
			piLine("splash", "local/heretic-pure", T, "a1"),
			piLine("ollama", "glm-5.3-flash:cloud", T, "a2"),
			piLine("ollama", "qwen3.8:27b", T, "a3"),
			piLine("opencode-go", "deepseek-v4.1-flash", T, "a4"),
		]);
		write(join(dir, "pi", "sessions", "-w", "1_b.jsonl"), [
			piLine("ollama", "gemma4:12b", T, "b1"),
			piLine("hosted", "shared-model", T, "b2"),
		]);
		await usage.scanner.scan();
		expect(
			[...new Set(usage.local("7d", 0).rows.map((r) => r.model))].sort(),
		).toEqual([
			"deepseek-v4.1-flash",
			"gemma4:12b[local]",
			"glm-5.3-flash:cloud",
			"local/heretic-pure[local]",
			"qwen3.8:27b[local]",
			"shared-model",
		]);
		const rep = await usage.report("7d", 0, { id: "m", name: "m" }, null),
			cost = (m: string) => rep.rows.find((r) => r.model === m)?.cost;
		expect([
			cost("local/heretic-pure[local]"),
			cost("gemma4:12b[local]"),
			cost("glm-5.3-flash:cloud"),
		]).toEqual([0, 0, null]);
		expect(cost("deepseek-v4.1-flash")).toBeGreaterThan(0);

		mkdirSync(join(dir, "pi"), { recursive: true });
		writeFileSync(
			join(dir, "pi", "models.json"),
			JSON.stringify({
				providers: { lab: { baseUrl: "http://10.1.2.3:8000/v1" } },
			}),
		);
		expect([
			(await readProviders("pi", join(dir, "pi", "sessions"))).get("lab")
				?.baseUrl,
			(await readProviders("omp", join(dir, "omp", "sessions"))).size,
		]).toEqual(["http://10.1.2.3:8000/v1", 3]);
		expect(
			parseLine("omp", piLine("splash", "local/heretic-pure"), {}),
		).toMatchObject({ provider: "splash", model: "local/heretic-pure" });
	});

	test("OMP PID registrations price native session at $0 & Codex retag", async () => {
		const file = join(dir, ".omp", "agent", "sessions", "-work", "1_a.jsonl");
		write(file, [piLine("splash", "local/heretic-pure", T, "a1")]);
		write(join(dir, ".omp", "agent", "sessions", "-work", "2_previous.jsonl"), [
			piLine("opencode-go", "deepseek-v4.1-flash", T, "p1"),
		]);
		writeFileSync(join(dir, ".omp", "agent", "models.yml"), OMP_YAML);
		const native = new Usage(store, {
				roots: () => ({
					...rootsIn(dir),
					omp: join(dir, ".omp", "agent", "sessions"),
				}),
			}),
			agent = {
				harness: "omp",
				sessionId: null,
				pid: 567890,
				status: "idle",
				cwd: "/work",
			} as Agent,
			prevFiles = openFilesSource.fn,
			prevHome = process.env.HOME;
		await native.scanner.scan();
		process.env.HOME = dir;
		openFilesSource.fn = async (pid) => (pid === agent.pid ? [file] : []);
		try {
			const p = native.priceAgent("omp:pid", await native.localAgent(agent));
			expect([p.cost, p.costSources, p.tokens.records]).toEqual([
				0,
				["local"],
				1,
			]);
			expect(
				native.priceAgent(
					"omp:previous",
					await native.localAgent({
						...agent,
						pid: null,
						meta: { resumeKey: "omp:previous" },
					}),
				).cost,
			).toBeGreaterThan(0);
			expect([
				(await native.localAgent({ ...agent, pid: null })).tokens.records,
				(await native.localAgent({ ...agent, status: "gone" })).tokens.records,
			]).toEqual([0, 0]);
		} finally {
			openFilesSource.fn = prevFiles;
			if (prevHome === undefined) delete process.env.HOME;
			else process.env.HOME = prevHome;
		}

		mkdirSync(join(dir, "codex"), { recursive: true });
		writeFileSync(
			join(dir, "codex", "config.toml"),
			'[model_providers.box]\nbase_url = "http://192.168.1.50:8080/v1"\n',
		);
		const lines = (provider: string, model: string) => [
				JSON.stringify({
					timestamp: new Date(T).toISOString(),
					type: "session_meta",
					payload: { id: "x", cwd: "/w", model_provider: provider },
				}),
				JSON.stringify({
					timestamp: new Date(T).toISOString(),
					type: "turn_context",
					payload: { cwd: "/w", model },
				}),
				JSON.stringify({
					timestamp: new Date(T + 1000).toISOString(),
					type: "event_msg",
					payload: {
						type: "token_count",
						info: {
							total_token_usage: {
								input_tokens: 1000,
								cached_input_tokens: 0,
								output_tokens: 100,
							},
						},
					},
				}),
			],
			day = join(
				dir,
				"codex",
				"sessions",
				...new Date(T).toISOString().slice(0, 10).split("-"),
			),
			id = (n: number) =>
				`rollout-${n}-0000000${n}-0000-0000-0000-000000000000.jsonl`;
		write(join(day, id(1)), lines("box", "qwen3.8-27b"));
		write(join(day, id(2)), lines("oss", "gpt-oss:20b"));
		write(join(day, id(3)), lines("openai", "gpt-6.2-sol"));

		const retagStore = new Store(":memory:"),
			retagUsage = new Usage(retagStore, { roots: () => rootsIn(dir) }),
			hour = Math.floor(T / HOUR) * HOUR,
			ins = retagStore.db.prepare(
				"INSERT INTO usage_hourly (hour,harness,model,project,session,input,cache_read,cache_write_5m,cache_write_1h,output,records) VALUES (?,?,?,'/w','s',?,0,0,0,0,1)",
			);
		mkdirSync(join(dir, "omp"), { recursive: true });
		writeFileSync(join(dir, "omp", "models.yml"), OMP_YAML);
		ins.run(hour, "omp", "local/heretic-pure", 100);
		ins.run(hour, "omp", "local/heretic-pure[local]", 5);
		await retagUsage.scanner.scan();
		expect(
			(
				retagStore.db
					.prepare(
						"SELECT DISTINCT model FROM usage_hourly WHERE harness='codex' ORDER BY model",
					)
					.all() as { model: string }[]
			).map((r) => r.model),
		).toEqual(["gpt-6.2-sol", "gpt-oss:20b[local]", "qwen3.8-27b[local]"]);
		expect(
			retagStore.db
				.prepare(
					"SELECT input, records FROM usage_hourly WHERE harness='omp' AND model='local/heretic-pure[local]'",
				)
				.get(),
		).toEqual({ input: 105, records: 2 });
		retagStore.close();
	});
});
