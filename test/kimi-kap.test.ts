import { describe, expect, test } from "bun:test";
import { realpath } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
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
const S4 = "session_d436c3e2-a95a-4d9f-97c8-b3524d5b709b";

describe("kimi-kap owner, usage, questions, controls, session & agent", () => {
	test("owner version gate & usage pagination", async () => {
		await withTempDir("pulsar-kap-version-", async (dir) => {
			const bin = await writeFakeBin(
				dir,
				"kimi",
				'#!/bin/sh\n[ "$1" = "--version" ] || exit 1\necho "$FIXTURE_VERSION"\n',
			);
			expect(
				await newKimiKapOwner([bin, "acp"], dir, { FIXTURE_VERSION: "2.8.1" }),
			).toBe(true);
			expect(
				await newKimiKapOwner([bin, "acp"], dir, { FIXTURE_VERSION: "1.52.0" }),
			).toBe(false);
		});

		const usage = { input_other: 20, output: 4, input_cache_read: 5 };
		const turn = (ordinal: number, extras = {}) => ({
			ordinal,
			kind: "agent",
			status: "ended",
			usage,
			steps: [{ usage }],
			...extras,
		});
		const client = {
			async request<T>(_m: string, path: string): Promise<T> {
				return (
					new URL(path, "http://127.0.0.1").searchParams.get(
						"before_ordinal",
					) === null
						? {
								turns: [turn(1), turn(2, { status: "running" })],
								has_more: true,
							}
						: { turns: [turn(0), turn(1)], has_more: false }
				) as T;
			},
		};
		const report = await kimiKapUsage(client, ROOT, "main");
		expect(report).toContain("2 of 2 settled turns");
		expect(report).toContain("Uncached input: 40");
		await expect(kimiKapUsage(client, ROOT, "../agent-1")).rejects.toThrow(
			"Invalid Kimi agent ID",
		);
	});

	test("questions, controls & child session ownership", async () => {
		const req = {
			questions: [
				{
					id: "q_0",
					question: "Material?",
					multi_select: true,
					allow_other: true,
					options: [
						{ id: "paper", label: "Paper" },
						{ id: "steel", label: "Steel" },
					],
				},
			],
		};
		const sig = new AbortController().signal;
		const qClient = {
			async request(_m: string, params: CreateElicitationRequest) {
				return {
					action: "accept",
					content: elicitationQuestions(params)?.answer({
						choice_0: ["Paper", "Steel"],
						other_0: ["Glass"],
					}),
				};
			},
		} as unknown as Pick<AgentContext, "request">;
		expect(await kimiKapQuestion(req, "owned-child", qClient, sig)).toEqual({
			answers: {
				q_0: {
					kind: "multi_with_other",
					option_ids: ["paper", "steel"],
					other_text: "Glass",
				},
			},
		});
		expect(
			await kimiKapQuestion(
				req,
				"owned-child",
				{ request: async () => ({ action: "decline" }) } as unknown as Pick<
					AgentContext,
					"request"
				>,
				sig,
			),
		).toEqual({ dismissed: true });

		const agent = {
			model: "model-a",
			thinking: "low",
			permission_mode: "manual",
			plan_mode: false,
			status: "idle",
			compacting: false,
		};
		const writes: unknown[] = [];
		let matches = true;
		const controls = new KimiKapControls({
			async request<T>(
				method: string,
				path: string,
				body?: unknown,
			): Promise<T> {
				if (method === "POST" && path === `/api/v1/sessions/${ROOT}/profile`) {
					const patch = (body as { agent_config?: object })?.agent_config;
					if (patch) {
						writes.push(patch);
						Object.assign(agent, patch);
					}
					return {
						agent: { ...agent },
						session: { id: matches ? ROOT : "foreign" },
					} as T;
				}
				if (path === "/api/v1/models")
					return {
						items: [
							{ model: "model-a", support_efforts: ["low", "high"] },
							{ model: "model-b" },
						],
					} as T;
				return {
					skills: [
						{ name: "exact", path: "/private/skill.md" },
						{ name: "terminal-only", scopes: ["tui"] },
					],
				} as T;
			},
		});
		const catalog = await controls.catalog(ROOT, "main");
		expect(catalog.configOptions).toMatchObject([
			{ id: "mode", currentValue: "default" },
			{ id: "model", currentValue: "model-a" },
			{ id: "thinking", currentValue: "low" },
		]);
		expect(JSON.stringify(catalog)).not.toContain("/private/");
		expect(
			catalog.availableCommands.some((c) => c.name.includes("terminal-only")),
		).toBe(false);
		expect(await controls.command(ROOT, "main", "/skill:exact arg1")).toEqual({
			kind: "skill",
			skill: { name: "exact", args: "arg1" },
		});
		await controls.set(ROOT, "main", "model", "model-b");
		expect(writes).toEqual([{ model: "model-b" }]);
		matches = false;
		await expect(controls.catalog(ROOT, "main")).rejects.toThrow(
			"exact session profile",
		);

		const cwd = await realpath(process.cwd());
		const iReq = {
			session_id: S4,
			agent_id: "agent-0",
			interaction_id: "approval_1",
			kind: "approval",
			request: { action: "touch" },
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
		const s = await KimiKapSession.open(
			{
				async request<T>(_m: string, path: string): Promise<T> {
					const page = /\/agents\/(\w+(?:-\d+)?)\/turns\?/.exec(path);
					if (page)
						return { turns: turns[page[1]!] ?? [], has_more: false } as T;
					if (path.endsWith("/interactions"))
						return { items: [iReq, { ...iReq, session_id: "wrong" }] } as T;
					if (path.endsWith("/prompts"))
						return { prompt_id: echo, status: "running" } as T;
					if (path.endsWith(":cancel")) return { cancelled: true } as T;
					return { id: S4, cwd, environment_id: "local" } as T;
				},
			},
			cwd,
			S4,
		);
		await s.turns("main");
		expect(s.parent("agent-0")).toBe("main");
		expect(
			await s.submit("agent-0", [{ type: "text", text: "hello" }], {
				promptId: echo,
			}),
		).toBe(echo);
		echo = "wrong";
		await expect(
			s.submit("agent-0", [], { promptId: "fixture" }),
		).rejects.toThrow(/Unconfirmed/);
		expect(await s.interactions()).toEqual([iReq]);
		expect(await s.cancel("agent-0")).toBe("busy");
		turns["agent-1"] = [
			{
				ordinal: 0,
				turn_id: "dup",
				status: "running",
				items: [
					{
						type: "tool_call",
						item_id: "s2",
						agent_refs: [{ agent_id: "agent-0", role: "child" }],
					},
				],
			},
		];
		await s.turns("agent-1");
		expect(s.owns("agent-0")).toBe(false);
	});

	test("continuation confirms urgent prompt & session/load restores inline images to owner", async () => {
		const cwd = await realpath(process.cwd());
		const turns: KapTurn[] = [];
		const started = Promise.withResolvers<void>();
		let [posts, replay] = [0, false];
		const [texts, seen]: [
			string[],
			Array<[string, string | undefined | null, string]>,
		] = [[], []];
		const S5 = "session_4aef7063-c422-4e94-a033-88cf84be4815";
		const request = async <T>(
			method: string,
			path: string,
			data?: unknown,
		): Promise<T> => {
			if (
				path === "/api/v1/sessions" ||
				path.endsWith(`/${S4}`) ||
				path.endsWith(`/${S5}`)
			)
				return {
					id: path.endsWith(`/${S5}`) ? S5 : S4,
					cwd,
					environment_id: "local",
				} as T;
			if (path.endsWith("/profile"))
				return {
					session: { id: path.includes(S5) ? S5 : S4 },
					agent: { status: "idle", permission_mode: "manual" },
				} as T;
			if (path.endsWith("/models") || path.endsWith("/interactions"))
				return { items: [] } as T;
			if (path.endsWith("/skills")) return { skills: [] } as T;
			if (replay && path.includes("/turns")) {
				const ag = path.includes("/agents/main/turns") ? "main" : "agent-0";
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
									text: "Read",
									attachments: [
										{
											kind: "image",
											url: `data:image/png;base64,${Buffer.from(ag).toString("base64")}`,
											media_type: "image/png",
										},
									],
								},
								...(ag === "main"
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
			}
			if (path.includes("/agents/main/turns"))
				return { turns: structuredClone(turns), has_more: false } as T;
			const req = data as { prompt_id: string };
			const steer = method === "POST" && path.endsWith("/steer");
			if (steer)
				Object.assign(turns[0]!, {
					status: "ended",
					outcome: "completed",
					continuation: "turn",
				});
			turns.push({
				turn_id: `turn-${posts}`,
				ordinal: posts++,
				status: steer ? "ended" : "running",
				...(steer && { outcome: "completed" }),
				items: [
					{
						item_id: req.prompt_id,
						type: "user_message",
						prompt_ids: [req.prompt_id],
						text: steer ? "urgent" : "start",
					},
					...(steer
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
		};
		const boot = () => {
			const closed = Promise.withResolvers<void>();
			const kap = new KimiKapAgent({ closed: closed.promise, request }, cwd);
			const c = new ClientApp()
				.onNotification(
					"session/update",
					({ params: { sessionId, update } }) => {
						const u = update as Record<string, unknown>;
						const content = u.content as
							| { type: string; text?: string; data?: string }
							| undefined;
						if (
							u.sessionUpdate === "agent_message_chunk" &&
							content?.type === "text"
						)
							texts.push(content.text!);
						if (
							replay &&
							u.sessionUpdate === "user_message_chunk" &&
							content?.type === "image"
						)
							seen.push([
								sessionId,
								u.messageId as string,
								Buffer.from(content.data!, "base64").toString(),
							]);
					},
				)
				.connect(kap.app);
			return {
				c,
				close: async () => {
					closed.resolve();
					await kap.close();
					c.close();
				},
			};
		};
		const b1 = boot();
		try {
			await b1.c.agent.request("initialize", {
				protocolVersion: PROTOCOL_VERSION,
				clientCapabilities: {},
			});
			const root = await b1.c.agent.request("session/new", {
				cwd,
				mcpServers: [],
			});
			const prompt = b1.c.agent.request("session/prompt", {
				sessionId: root.sessionId,
				prompt: [{ type: "text", text: "start" }],
			});
			await started.promise;
			expect(
				(
					await b1.c.agent.request<{ outcome: string }>("_session/steering", {
						sessionId: root.sessionId,
						prompt: [{ type: "text", text: "urgent" }],
					})
				).outcome,
			).toBe("injected");
			expect((await prompt).stopReason).toBe("end_turn");
			expect(texts).toEqual(["received urgent input"]);
		} finally {
			await b1.close();
		}

		replay = true;
		const b2 = boot();
		try {
			await b2.c.agent.request("initialize", {
				protocolVersion: PROTOCOL_VERSION,
				clientCapabilities: {},
			});
			await b2.c.agent.request("session/load", {
				sessionId: S5,
				cwd,
				mcpServers: [],
			});
			expect(seen).toEqual([
				[S5, "question", "main"],
				[`${S5}/agents/agent-0`, "question", "agent-0"],
			]);
		} finally {
			await b2.close();
		}
	});

	/** A KAP session with one submitted prompt. The test controls its turns. */
	const observed = async (
		body: (ctx: {
			turns: KapTurn[];
			texts: string[];
			prompt: Promise<unknown>;
			fail: (count: number) => void;
		}) => Promise<void>,
	) => {
		const cwd = await realpath(process.cwd());
		const turns: KapTurn[] = [];
		const texts: string[] = [];
		const started = Promise.withResolvers<void>();
		const closed = Promise.withResolvers<void>();
		let failures = 0;
		const request = async <T>(
			_method: string,
			path: string,
			data?: unknown,
		): Promise<T> => {
			if (path === "/api/v1/sessions" || path.endsWith(`/${S4}`))
				return { id: S4, cwd, environment_id: "local" } as T;
			if (path.endsWith("/profile"))
				return {
					session: { id: S4 },
					agent: { status: "idle", permission_mode: "manual" },
				} as T;
			if (path.endsWith("/models") || path.endsWith("/interactions"))
				return { items: [] } as T;
			if (path.endsWith("/skills")) return { skills: [] } as T;
			if (path.includes("/agents/main/turns")) {
				if (failures-- > 0) throw new Error("one failed poll");
				return { turns: structuredClone(turns), has_more: false } as T;
			}
			const { prompt_id } = data as { prompt_id: string };
			turns.push({
				turn_id: "turn-0",
				ordinal: 0,
				status: "running",
				items: [
					{
						item_id: prompt_id,
						type: "user_message",
						prompt_ids: [prompt_id],
						text: "start",
					},
				],
			});
			started.resolve();
			return { prompt_id, status: "running" } as T;
		};
		const kap = new KimiKapAgent({ closed: closed.promise, request }, cwd);
		const client = new ClientApp()
			.onNotification("session/update", ({ params: { update } }) => {
				if (
					update.sessionUpdate === "agent_message_chunk" &&
					update.content.type === "text"
				)
					texts.push(update.content.text);
			})
			.connect(kap.app);
		try {
			await client.agent.request("initialize", {
				protocolVersion: PROTOCOL_VERSION,
				clientCapabilities: {},
			});
			const { sessionId } = await client.agent.request("session/new", {
				cwd,
				mcpServers: [],
			});
			const prompt = client.agent.request("session/prompt", {
				sessionId,
				prompt: [{ type: "text", text: "start" }],
			});
			prompt.catch(() => {});
			await started.promise;
			await body({
				turns,
				texts,
				prompt,
				fail: (count) => {
					failures = count;
				},
			});
		} finally {
			closed.resolve();
			kap.close();
			client.close();
		}
	};
	const say = (text: string) => ({
		item_id: `say-${text}`,
		type: "assistant_message" as const,
		text,
	});

	test("a turn that background work starts later is observed", () =>
		observed(async ({ turns, texts, prompt }) => {
			Object.assign(turns[0]!, {
				status: "ended",
				outcome: "completed",
				continuation: "background",
			});
			expect(await prompt).toMatchObject({ stopReason: "end_turn" });
			await delay(300);
			turns.push({
				turn_id: "turn-1",
				ordinal: 1,
				status: "running",
				items: [say("the build ended")],
			});
			await until(() => texts.includes("the build ended"), 4000);
		}));

	test("one failed poll does not fail a prompt that still runs", () =>
		observed(async ({ turns, texts, prompt, fail }) => {
			fail(1);
			await delay(300);
			turns[0]!.items.push(say("still here"));
			await until(() => texts.includes("still here"), 4000);
			Object.assign(turns[0]!, { status: "ended", outcome: "completed" });
			expect(await prompt).toMatchObject({ stopReason: "end_turn" });
		}));
});
