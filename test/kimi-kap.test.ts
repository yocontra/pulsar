import { describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { readFile, realpath, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type {
	AgentContext,
	CreateElicitationRequest,
} from "@agentclientprotocol/sdk";
import { ClientApp, PROTOCOL_VERSION } from "@agentclientprotocol/sdk";
import { elicitationQuestions } from "../src/harnesses/acp-questions.ts";
import { KimiKapAgent } from "../src/harnesses/kimi-kap-agent.ts";
import { KimiKapControls } from "../src/harnesses/kimi-kap-controls.ts";
import { newKimiKapOwner } from "../src/harnesses/kimi-kap-owner.ts";
import { kimiKapQuestion } from "../src/harnesses/kimi-kap-questions.ts";
import { kimiKapUsage } from "../src/harnesses/kimi-kap-reports.ts";
import {
	type KapTurn,
	KimiKapSession,
} from "../src/harnesses/kimi-kap-session.ts";
import { until, withTempDir, writeFakeBin } from "./helpers.ts";

const ROOT = "session_06c1e6c4-61c9-421f-a0a9-9843d51978ca";
const SESSION_D4 = "session_d436c3e2-a95a-4d9f-97c8-b3524d5b709b";

describe("kimi-kap owner & reports & bridge", () => {
	test("only the verified stock Kimi version and command choose a fresh KAP owner", async () => {
		await withTempDir("pulsar-kap-version-", async (dir) => {
			const binary = await writeFakeBin(
				dir,
				"kimi",
				'#!/bin/sh\n[ "$1" = "--version" ] || exit 1\necho "$FIXTURE_VERSION"\n',
			);
			const env = { FIXTURE_VERSION: "2.8.1" };
			expect(await newKimiKapOwner([binary, "acp"], dir, env)).toBe(true);
			expect(
				await newKimiKapOwner([binary, "acp"], dir, {
					FIXTURE_VERSION: "1.52.0",
				}),
			).toBe(false);
			expect(await newKimiKapOwner([binary, "acp", "--custom"], dir, env)).toBe(
				false,
			);
			expect(await newKimiKapOwner(["some-adapter", "acp"], dir, env)).toBe(
				false,
			);
		});
	});

	test("Kimi usage paginates backward and uses each settled turn total once", async () => {
		const usage = { input_other: 20, output: 4, input_cache_read: 5 };
		const slots: Array<string | null> = [];
		const client = {
			async request<T>(method: string, path: string): Promise<T> {
				expect(method).toBe("GET");
				expect(path).toStartWith(`/api/v1/sessions/${ROOT}/agents/main/turns?`);
				const before = new URL(path, "http://127.0.0.1").searchParams.get(
					"before_ordinal",
				);
				slots.push(before);
				const turn = (ordinal: number, extras = {}) => ({
					ordinal,
					kind: "agent",
					status: "ended",
					usage,
					steps: [{ usage }],
					...extras,
				});
				return (
					before === null
						? {
								turns: [turn(1), turn(2, { status: "running" })],
								has_more: true,
							}
						: { turns: [turn(0), turn(1)], has_more: false }
				) as T;
			},
		};
		const report = await kimiKapUsage(client, ROOT, "main");
		expect(slots).toEqual([null, "1"]);
		expect(report).toContain("2 of 2 settled turns");
		expect(report).toContain("Uncached input: 40");
		expect(report).toContain("Cache reads: 10");
		expect(report).toContain("Output: 8");
		await expect(kimiKapUsage(client, ROOT, "../agent-1")).rejects.toThrow(
			"Invalid Kimi agent ID",
		);
	});

	test("a killed KAP bridge terminates its own private server", async () => {
		await withTempDir("pulsar-kap-crash-", async (directory) => {
			const marker = join(directory, "stopped");
			const binary = await writeFakeBin(
				directory,
				"kimi",
				`#!${process.execPath}\nconst path = require("node:path");\nrequire(path.resolve(${JSON.stringify(join(directory, "server.cjs"))}));\n`,
			);
			await writeFile(
				join(directory, "server.cjs"),
				`const {writeFileSync}=require("node:fs");
				process.once("SIGTERM",()=>{writeFileSync("stopped",String(process.pid));process.exit(0)});
				console.log(JSON.stringify({origin:"http://127.0.0.1:12345",token:"a-private-fixture-token",kimi_agent_protocol_version:"1.0.0"}));
				setInterval(()=>{},10000);`,
			);
			const moduleUrl = new URL(
				"../src/harnesses/kimi-kap-client.ts",
				import.meta.url,
			).href;
			const program = `import(${JSON.stringify(moduleUrl)}).then(async({KimiKapClient})=>{
				const c=await KimiKapClient.start(${JSON.stringify(binary)},process.cwd(),process.env);
				console.log(c.pid);await c.closed;
			});`;
			const bridge = spawn(process.execPath, ["-e", program], {
				cwd: directory,
				stdio: ["ignore", "pipe", "pipe"],
			});
			const closed = once(bridge, "close");
			let output = "";
			bridge.stdout.on("data", (data) => {
				output += data;
			});
			try {
				await until(() => /^\d+\r?\n$/.test(output), 6000);
				const pid = Number(output);
				bridge.kill("SIGKILL");
				await closed;
				if (process.platform === "win32") {
					await until(() => {
						try {
							process.kill(pid, 0);
							return false;
						} catch {
							return true;
						}
					}, 6000);
				} else {
					await until(
						async () =>
							(await readFile(marker, "utf8").catch(() => "")) ===
							output.trim(),
						6000,
					);
				}
				expect(pid).toBeGreaterThan(1);
			} finally {
				bridge.kill();
				await closed;
			}
		});
	});
});

describe("kimi-kap questions & controls", () => {
	const request = {
		questions: [
			{
				id: "q_0",
				question: "Choose a color?",
				allow_other: true,
				options: [
					{ id: "red", label: "Red" },
					{ id: "blue", label: "Blue" },
				],
			},
			{
				id: "q_1",
				question: "Choose a material?",
				multi_select: true,
				allow_other: true,
				options: [
					{ id: "paper", label: "Paper" },
					{ id: "steel", label: "Steel" },
				],
			},
			{
				id: "q_2",
				question: "Choose a size?",
				options: [
					{ id: "short", label: "Short" },
					{ id: "long", label: "Long" },
				],
			},
		],
	};
	const signal = new AbortController().signal;

	test("Kimi questions round trip through the ACP form with exact selected IDs", async () => {
		const client = {
			async request(method: string, params: CreateElicitationRequest) {
				expect(method).toBe("elicitation/create");
				expect(params).toMatchObject({ sessionId: "owned-child" });
				const content = elicitationQuestions(params)?.answer({
					choice_0: ["Blue"],
					choice_1: ["Paper", "Steel"],
					other_1: ["Glass"],
					choice_2: ["Skip this field"],
				});
				return { action: "accept", content };
			},
		} as unknown as Pick<AgentContext, "request">;
		expect(
			await kimiKapQuestion(request, "owned-child", client, signal),
		).toEqual({
			answers: {
				q_0: { kind: "single", option_id: "blue" },
				q_1: {
					kind: "multi_with_other",
					option_ids: ["paper", "steel"],
					other_text: "Glass",
				},
				q_2: { kind: "skipped" },
			},
		});
	});

	test("Kimi questions decline unknown or conflicting choices and cancelled prompts", async () => {
		for (const response of [
			{ action: "decline" },
			{ action: "accept", content: { choice_0: "sibling-id" } },
			{ action: "accept", content: { choice_0: "blue", other_0: "green" } },
			{ action: "accept", content: { choice_1: ["paper", "paper"] } },
		]) {
			const client = { request: async () => response } as unknown as Pick<
				AgentContext,
				"request"
			>;
			expect(
				await kimiKapQuestion(request, "owned-child", client, signal),
			).toEqual({ dismissed: true });
		}
		const unused = {
			request() {
				throw new Error("must not send");
			},
		} as unknown as Pick<AgentContext, "request">;
		expect(
			await kimiKapQuestion(
				request,
				"owned-child",
				unused,
				AbortSignal.abort(),
			),
		).toEqual({ dismissed: true });
	});

	test("KAP controls advertise and verify the exact provider profile before sending a prompt", async () => {
		const agent = {
			model: "model-a",
			thinking: "low",
			permission_mode: "manual",
			plan_mode: false,
			status: "idle",
			compacting: false,
		};
		const profileWrites: unknown[] = [];
		let profileMatches = true;
		let ignoreWrites = false;
		const client = {
			async request<T>(
				method: string,
				path: string,
				body?: unknown,
			): Promise<T> {
				if (method === "POST" && path === `/api/v1/sessions/${ROOT}/profile`) {
					const patch = (body as { agent_config?: object })?.agent_config;
					if (patch) {
						profileWrites.push(patch);
						if (!ignoreWrites) Object.assign(agent, patch);
					}
					return {
						agent: { ...agent },
						session: { id: profileMatches ? ROOT : "foreign" },
					} as T;
				}
				if (path === "/api/v1/models") {
					return {
						items: [
							{
								model: "model-a",
								display_name: "A",
								support_efforts: ["low", "high"],
							},
							{
								model: "model-b",
								display_name: "B",
								support_efforts: ["low", "high"],
							},
							{ model: "duplicate", provider: "a" },
							{ model: "duplicate", provider: "b" },
						],
					} as T;
				}
				if (path === `/api/v1/sessions/${ROOT}/skills`) {
					return {
						skills: [
							{
								name: "exact",
								path: "/private/skill.md",
								description: "Qualified skill",
							},
							{ name: "terminal-only", scopes: ["tui"] },
							{ name: "server-only", scopes: ["web"] },
						],
					} as T;
				}
				throw new Error(`unexpected request ${method} ${path}`);
			},
		};
		const controls = new KimiKapControls(client);
		const catalog = await controls.catalog(ROOT, "main");
		expect(catalog.configOptions).toMatchObject([
			{ id: "mode", category: "mode", currentValue: "default" },
			{
				id: "model",
				category: "model",
				currentValue: "model-a",
				options: [{ value: "model-a" }, { value: "model-b" }],
			},
			{ id: "thinking", category: "thought_level", currentValue: "low" },
		]);
		expect(JSON.stringify(catalog)).not.toContain("/private/");
		expect(
			catalog.availableCommands.some((c) => c.name.includes("terminal-only")),
		).toBe(false);
		expect(
			catalog.availableCommands.some((c) => c.name === "skill:server-only"),
		).toBe(true);
		expect(await controls.catalog(ROOT, "agent-0")).toEqual({
			configOptions: [],
			availableCommands: [
				expect.objectContaining({ name: "usage" }),
				expect.objectContaining({ name: "tasks" }),
			],
		});
		expect(
			await controls.command(
				ROOT,
				"main",
				"/skill:exact check previous\nkeep both lines",
			),
		).toEqual({
			kind: "skill",
			skill: { name: "exact", args: "check previous\nkeep both lines" },
		});
		for (const call of [
			() => controls.command(ROOT, "agent-0", "/skill:exact"),
			() => controls.command(ROOT, "main", "/skill:terminal-only"),
			() => controls.set(ROOT, "main", "model", "duplicate"),
		]) {
			await expect(call()).rejects.toThrow();
		}
		await controls.set(ROOT, "main", "model", "model-b");
		await controls.set(ROOT, "main", "thinking", "high");
		await controls.set(ROOT, "main", "mode", "plan");
		await controls.set(ROOT, "main", "mode", "auto");
		expect(profileWrites).toEqual([
			{ model: "model-b" },
			{ thinking: "high" },
			{ plan_mode: true },
			{ plan_mode: false, permission_mode: "auto" },
		]);
		agent.status = "running";
		await expect(controls.set(ROOT, "main", "mode", "default")).rejects.toThrow(
			"idle",
		);
		expect(profileWrites).toHaveLength(4);
		agent.status = "idle";
		ignoreWrites = true;
		await expect(controls.set(ROOT, "main", "mode", "default")).rejects.toThrow(
			"confirm",
		);
		profileMatches = false;
		await expect(controls.catalog(ROOT, "main")).rejects.toThrow(
			"exact session profile",
		);
	});
});

describe("kimi-kap session & agent", () => {
	test("Kimi child controls require exact roster and session evidence", async () => {
		const cwd = await realpath(process.cwd());
		const root = { id: SESSION_D4, cwd, environment_id: "local" };
		const seen: Array<{ path: string; data?: unknown }> = [];
		const requested = {
			session_id: SESSION_D4,
			agent_id: "agent-0",
			interaction_id: "approval_1",
			kind: "approval",
			request: { action: "touch marker" },
		};
		const turns: Record<string, KapTurn[]> = {
			main: [
				{
					ordinal: 0,
					turn_id: "spawn",
					status: "running",
					items: [
						{
							type: "tool_call",
							item_id: "spawn",
							agent_refs: [
								{ agent_id: "agent-0", role: "child" },
								{ agent_id: "agent-1", role: "child" },
							],
						},
					],
				},
			],
			"agent-0": [
				{ ordinal: 0, turn_id: "busy", status: "running", items: [] },
			],
		};
		let echo = "fixture";
		const client = {
			async request<T>(
				_method: string,
				path: string,
				data?: unknown,
			): Promise<T> {
				seen.push({ path, data });
				const page = /\/agents\/(\w+(?:-\d+)?)\/turns\?/.exec(path);
				if (page) return { turns: turns[page[1]!] ?? [], has_more: false } as T;
				if (path.endsWith("/interactions")) {
					return {
						items: [
							requested,
							{ ...requested, session_id: "wrong" },
							{ ...requested, agent_id: "agent-999" },
							{ ...requested, interaction_id: "../bad" },
						],
					} as T;
				}
				if (path.endsWith("/prompts"))
					return { prompt_id: echo, status: "running" } as T;
				if (path.endsWith(":cancel")) return { cancelled: true } as T;
				return root as T;
			},
		};
		const s = await KimiKapSession.open(client, cwd, SESSION_D4);
		expect(s.owns("agent-0")).toBe(false);
		await expect(s.submit("agent-0", [])).rejects.toThrow();
		await s.turns("main");
		expect(s.parent("agent-0")).toBe("main");
		expect(
			await s.submit("agent-0", [{ type: "text", text: "hello" }], {
				promptId: echo,
			}),
		).toBe(echo);
		expect(seen.at(-1)?.data).toEqual({
			agent_id: "agent-0",
			content: [{ type: "text", text: "hello" }],
			prompt_id: echo,
		});
		echo = "wrong";
		await expect(
			s.submit("agent-0", [], { promptId: "fixture" }),
		).rejects.toThrow(/Unconfirmed/);
		expect(await s.interactions()).toEqual([requested]);
		await expect(
			s.answer({ ...requested, agent_id: "agent-1" }, { decision: "approved" }),
		).rejects.toThrow(/Unknown/);
		await s.answer(requested, { decision: "rejected" });
		expect(seen.at(-1)?.path.endsWith("/interactions/approval_1")).toBe(true);
		expect(await s.cancel("agent-0")).toBe("busy");
		expect(seen.at(-1)?.data).toEqual({
			agent_id: "agent-0",
			include_background: false,
		});
		turns["agent-0"]![0]!.items.push({
			type: "tool_call",
			item_id: "nested",
			agent_refs: [{ role: "child", agent_id: "agent-2" }],
		});
		await s.turns("agent-0");
		expect(s.owns("agent-2")).toBe(true);
		turns["agent-1"] = [
			{
				ordinal: 0,
				turn_id: "duplicate",
				status: "running",
				items: [
					{
						type: "tool_call",
						item_id: "spawn2",
						agent_refs: [{ agent_id: "agent-0", role: "child" }],
					},
				],
			},
		];
		await s.turns("agent-1");
		expect(s.owns("agent-0")).toBe(false);
		expect(s.owns("agent-2")).toBe(false);
		await expect(s.cancel("agent-0")).rejects.toThrow();
		await expect(
			KimiKapSession.open(client, cwd, SESSION_D4.replace("d436", "e436")),
		).rejects.toThrow(/requested/);
		await expect(
			KimiKapSession.open(client, cwd, "../agent-0"),
		).rejects.toThrow(/Invalid/);
	});

	test("a Kimi continuation confirms the urgent prompt once and preserves its reply in the original managed conversation", async () => {
		const cwd = await realpath(process.cwd());
		const turns: KapTurn[] = [];
		const started = Promise.withResolvers<void>();
		let posts = 0;
		const server = {
			closed: new Promise<void>(() => {}),
			async request<T>(
				method: string,
				path: string,
				data?: unknown,
			): Promise<T> {
				if (path === "/api/v1/sessions")
					return { id: SESSION_D4, cwd, environment_id: "local" } as T;
				if (path.endsWith("/profile"))
					return {
						session: { id: SESSION_D4 },
						agent: { status: "idle", permission_mode: "manual" },
					} as T;
				if (path.endsWith("/models") || path.endsWith("/interactions"))
					return { items: [] } as T;
				if (path.endsWith("/skills")) return { skills: [] } as T;
				if (path.includes("/agents/main/turns"))
					return { turns: structuredClone(turns), has_more: false } as T;
				if (
					method === "POST" &&
					(path.endsWith("/prompts") || path.endsWith("/steer"))
				) {
					const req = data as { prompt_id: string; agent_id: string };
					expect(req.agent_id).toBe("main");
					const steering = path.endsWith("/steer");
					if (steering)
						Object.assign(turns[0]!, {
							status: "ended",
							outcome: "completed",
							continuation: "turn",
						});
					turns.push({
						turn_id: `turn-${posts}`,
						ordinal: posts++,
						status: steering ? "ended" : "running",
						...(steering && { outcome: "completed" }),
						items: [
							{
								item_id: req.prompt_id,
								type: "user_message",
								prompt_ids: [req.prompt_id],
								text: steering ? "urgent" : "start",
							},
							...(steering
								? [
										{
											item_id: "reply",
											type: "assistant_message",
											text: "received urgent input",
										},
									]
								: []),
						],
					});
					started.resolve();
					return { prompt_id: req.prompt_id, status: "running" } as T;
				}
				throw new Error(`Unexpected request ${path}`);
			},
		};
		const kap = new KimiKapAgent(server, cwd);
		const texts: string[] = [];
		const c = new ClientApp()
			.onNotification("session/update", ({ params: { update } }) => {
				if (
					update.sessionUpdate === "agent_message_chunk" &&
					update.content.type === "text"
				)
					texts.push(update.content.text);
			})
			.connect(kap.app);
		try {
			await c.agent.request("initialize", {
				protocolVersion: PROTOCOL_VERSION,
				clientCapabilities: {},
			});
			const root = await c.agent.request("session/new", {
				cwd,
				mcpServers: [],
			});
			const prompt = c.agent.request("session/prompt", {
				sessionId: root.sessionId,
				prompt: [{ type: "text", text: "start" }],
			});
			await started.promise;
			const steer = await c.agent.request<{ outcome: string }>(
				"_session/steering",
				{
					sessionId: root.sessionId,
					prompt: [{ type: "text", text: "urgent" }],
				},
			);
			expect(steer.outcome).toBe("injected");
			expect((await prompt).stopReason).toBe("end_turn");
			expect(texts).toEqual(["received urgent input"]);
			expect(posts).toBe(2);
			expect(
				await c.agent.request("_session/steering", {
					sessionId: SESSION_D4,
					prompt: [{ type: "text", text: "later" }],
				}),
			).toEqual({ outcome: "promptRequired", reason: "noRunningTurn" });
			expect(posts).toBe(2);
		} finally {
			kap.close();
			c.close();
		}
	});

	test("Kimi history restores inline images only to the user message and agent that own them", async () => {
		const id = "session_4aef7063-c422-4e94-a033-88cf84be4815";
		const cwd = await realpath(process.cwd());
		const closed = Promise.withResolvers<void>();
		const seen: Array<[string, string | undefined | null, string]> = [];
		const server = {
			closed: closed.promise,
			async request<T>(_method: string, path: string): Promise<T> {
				if (path.endsWith(id)) return { id, cwd, environment_id: "local" } as T;
				if (path.endsWith("/profile"))
					return {
						session: { id },
						agent: { status: "idle", permission_mode: "manual" },
					} as T;
				if (path.endsWith("/models") || path.endsWith("/interactions"))
					return { items: [] } as T;
				if (path.endsWith("/skills")) return { skills: [] } as T;
				const agent = path.includes("/agents/main/turns")
					? "main"
					: path.includes("/agents/agent-0/turns")
						? "agent-0"
						: undefined;
				if (!agent) throw Error("Unexpected request");
				const data = Buffer.from(agent).toString("base64");
				return {
					has_more: false,
					turns: [
						{
							ordinal: 0,
							turn_id: "turn",
							status: "ended",
							items: [
								{
									type: "user_message",
									item_id: "question",
									text: "Read the image",
									attachments: [
										{
											kind: "image",
											url: `data:image/png;base64,${data}`,
											media_type: "image/png",
										},
										{
											kind: "image",
											url: "https://example.invalid/a",
											media_type: "image/png",
										},
										{
											kind: "file",
											url: "file:///private/file",
											media_type: "image/png",
										},
										{
											kind: "image",
											url: `data:image/png;base64,${data}`,
											media_type: "image/jpeg",
										},
									],
								},
								...(agent === "main"
									? [
											{
												type: "tool_call",
												name: "Agent",
												item_id: "spawn",
												agent_refs: [{ role: "child", agent_id: "agent-0" }],
											},
										]
									: []),
							],
						},
					],
				} as T;
			},
		};
		const kap = new KimiKapAgent(server, cwd);
		const c = new ClientApp()
			.onNotification("session/update", ({ params: { sessionId, update } }) => {
				if (
					update.sessionUpdate === "user_message_chunk" &&
					update.content.type === "image"
				)
					seen.push([
						sessionId,
						update.messageId,
						Buffer.from(update.content.data, "base64").toString(),
					]);
			})
			.connect(kap.app);
		try {
			await c.agent.request("initialize", {
				protocolVersion: PROTOCOL_VERSION,
				clientCapabilities: {},
			});
			await c.agent.request("session/load", {
				sessionId: id,
				cwd,
				mcpServers: [],
			});
			expect(seen).toEqual([
				[id, "question", "main"],
				[`${id}/agents/agent-0`, "question", "agent-0"],
			]);
		} finally {
			closed.resolve();
			await kap.close();
		}
	});
});
