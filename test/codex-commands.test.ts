import { describe, expect, test } from "bun:test";
import { CodexRpcError } from "../src/harnesses/codex-rpc.ts";
import type { Caller } from "../src/service/caller.ts";
import { Controls } from "../src/service/controls.ts";
import type { Agent } from "../src/types.ts";

const CODEX_ID = "0195a000-0000-7000-8000-000000000001";

const makeAgent = (
	harness: string,
	sid: string,
	over: Partial<Agent> = {},
): Agent => ({
	id: `${harness}:${sid}`,
	name: "agent",
	harness,
	sessionId: sid,
	pid: 1234,
	cwd: "/tmp/proj",
	project: "proj",
	branch: "main",
	tags: [],
	status: "idle",
	model: null,
	activity: null,
	inbound: "accept",
	registered: true,
	reach: "push",
	lastSeen: 0,
	createdAt: 0,
	meta: {},
	...over,
});

describe("native non-tmux commands", () => {
	test("Codex runs native RPC commands without tmux and keeps terminal-only fallback", async () => {
		const agent = makeAgent("codex", CODEX_ID);
		const calls: Array<[string, unknown]> = [];
		let threadStatus: "idle" | "active" = "idle";
		let rpcError: Error | null = null;
		const controls = new Controls({
			lookup: (id) => (id === agent.id ? agent : undefined),
			sessions: { extensionFor: () => undefined },
			catalog: {
				home: () => "/tmp/nonexistent-pulsar-home",
				version: async () => "0.180.0",
			},
			ports: {
				pane: async () => null,
				codexReady: async () => true,
				codex: async (batch) => {
					calls.push(...batch);
					return batch.map(([method]) => {
						if (rpcError && method !== "thread/read") throw rpcError;
						switch (method) {
							case "thread/read":
								return {
									thread: {
										id: CODEX_ID,
										name: "Billing fix",
										status: { type: threadStatus },
										model: "gpt-6",
										reasoningEffort: "high",
										cwd: "/tmp/proj",
									},
								};
							case "collaborationMode/list":
								return {
									data: [{ mode: "plan", reasoning_effort: "medium" }],
								};
							case "config/read":
								return { config: { plan_mode_reasoning_effort: "high" } };
							case "thread/goal/get":
								return {
									goal: {
										objective: "Ship billing v2",
										status: "active",
										tokensUsed: 1200,
										tokenBudget: 5000,
									},
								};
							case "thread/fork":
								return {
									thread: { id: "0195a000-0000-7000-8000-000000000002" },
								};
							case "thread/backgroundTerminals/list":
								return {
									data: [
										{ id: "bg-1", status: "running", command: "bun test" },
									],
								};
							case "account/rateLimits/read":
								return {
									rateLimitsByLimitId: {
										codex: { limitId: "codex", primary: { usedPercent: 35 } },
									},
								};
							case "mcpServerStatus/list":
								return {
									data: [
										{
											name: "pulsar",
											authStatus: "connected",
											tools: ["send"],
										},
									],
								};
							default:
								return {};
						}
					});
				},
			},
		});

		const cat = await controls.commands(agent.id);
		expect(cat.runnable).toBe(true);
		const byName = new Map(cat.commands.map((c) => [c.name, c]));
		for (const name of [
			"rename",
			"compact",
			"goal",
			"plan",
			"review",
			"fork",
			"archive",
			"ps",
			"stop",
			"status",
			"usage",
			"mcp",
		]) {
			expect(byName.get(name)?.terminalOnly).toBeUndefined();
			expect(byName.get(name)?.dialog).toBeUndefined();
		}
		expect(byName.get("clear")?.terminalOnly).toBe(true);
		expect(byName.get("vim")?.terminalOnly).toBe(true);

		expect(await controls.run(agent, "/rename New Thread")).toMatchObject({
			result: "ok",
			via: "codex-app-server",
			detail: "Renamed thread to New Thread",
		});
		expect(await controls.run(agent, "/rename")).toMatchObject({
			result: "failed",
			via: "codex-app-server",
		});
		expect(await controls.run(agent, "/compact")).toMatchObject({
			result: "ok",
			via: "codex-app-server",
		});
		expect(await controls.run(agent, "/goal")).toMatchObject({
			result: "ok",
			detail: expect.stringContaining("Ship billing v2"),
		});
		expect(await controls.run(agent, "/goal Fix flaky test")).toMatchObject({
			result: "ok",
			detail: "Goal set: Fix flaky test",
		});
		expect(await controls.run(agent, "/goal clear")).toMatchObject({
			result: "ok",
			detail: "Cleared thread goal.",
		});
		expect(await controls.run(agent, "/plan")).toMatchObject({
			result: "ok",
			via: "codex-app-server",
			mode: "plan",
		});
		expect(await controls.run(agent, "/review")).toMatchObject({
			result: "ok",
		});
		expect(calls.at(-1)).toEqual([
			"review/start",
			{ threadId: CODEX_ID, target: { type: "uncommittedChanges" } },
		]);
		expect(await controls.run(agent, "/review focus on auth")).toMatchObject({
			result: "ok",
		});
		expect(calls.at(-1)).toEqual([
			"review/start",
			{
				threadId: CODEX_ID,
				target: { type: "custom", instructions: "focus on auth" },
			},
		]);
		expect(await controls.run(agent, "/fork")).toMatchObject({
			result: "ok",
			detail: expect.stringContaining("0195a000-0000-7000-8000-000000000002"),
		});
		expect(await controls.run(agent, "/archive")).toMatchObject({
			result: "ok",
		});
		expect(await controls.run(agent, "/ps")).toMatchObject({
			result: "ok",
			detail: expect.stringContaining("bg-1"),
		});
		expect(await controls.run(agent, "/stop")).toMatchObject({ result: "ok" });
		expect(await controls.run(agent, "/status")).toMatchObject({
			result: "ok",
			detail: expect.stringContaining("Billing fix"),
		});
		expect(await controls.run(agent, "/usage")).toMatchObject({
			result: "ok",
			detail: expect.stringContaining("35% used"),
		});
		expect(await controls.run(agent, "/mcp")).toMatchObject({
			result: "ok",
			detail: expect.stringContaining("pulsar: connected"),
		});

		threadStatus = "active";
		expect(await controls.run(agent, "/compact")).toMatchObject({
			result: "busy",
		});
		expect(await controls.run(agent, "/plan")).toMatchObject({
			result: "busy",
		});
		expect(await controls.run(agent, "/review")).toMatchObject({
			result: "busy",
		});
		threadStatus = "idle";

		rpcError = new CodexRpcError(-32601, "Method not found");
		expect(await controls.run(agent, "/archive")).toMatchObject({
			result: "unsupported",
		});
		rpcError = null;

		expect(await controls.run(agent, "/clear")).toMatchObject({
			result: "unsupported",
			via: "tmux",
		});
		expect(await controls.run(agent, "/vim")).toMatchObject({
			result: "unsupported",
			via: "tmux",
		});
	});

	test("Codex keeps builtins terminal-only when codexReady is false", async () => {
		const agent = makeAgent("codex", CODEX_ID);
		const controls = new Controls({
			lookup: (id) => (id === agent.id ? agent : undefined),
			sessions: { extensionFor: () => undefined },
			catalog: {
				home: () => "/tmp/nonexistent-pulsar-home",
				version: async () => "0.180.0",
			},
			ports: {
				pane: async () => null,
				codexReady: async () => false,
				codex: async () => {
					throw new Error("should not call RPC");
				},
			},
		});
		const cat = await controls.commands(agent.id);
		expect(cat.runnable).toBe(false);
		expect(cat.commands.find((c) => c.name === "rename")?.terminalOnly).toBe(
			true,
		);
		expect((await controls.run(agent, "/rename Foo")).result).toBe(
			"unsupported",
		);
	});

	test("OMP and Pi expose extension nativeBuiltins without tmux and allow read-only while busy", async () => {
		for (const harness of ["omp", "pi"] as const) {
			const agent = makeAgent(harness, "s1");
			const nativeBuiltins =
				harness === "omp"
					? [
							"rename",
							"compact",
							"goal",
							"loop",
							"plan",
							"vibe",
							"context",
							"session",
							"jobs",
							"tools",
						]
					: ["name", "compact", "context", "session"];
			const asked: Array<Record<string, unknown>> = [];
			let controls: Controls;
			const ext = {
				emit: (ev: string, data: unknown) => {
					if (ev !== "control") return;
					const req = data as Record<string, unknown>;
					asked.push(req);
					const ans =
						req.kind === "commands"
							? { result: "ok", commands: [], nativeBuiltins }
							: { result: "ok", detail: `handled ${String(req.line)}` };
					queueMicrotask(() =>
						controls.answer(agent.id, { requestId: req.requestId, ...ans }),
					);
				},
			} as Caller;
			controls = new Controls({
				lookup: (id) => (id === agent.id ? agent : undefined),
				sessions: { extensionFor: () => ext },
				catalog: {
					home: () => "/tmp/nonexistent-pulsar-home",
					version: async () => null,
				},
				ports: { pane: async () => null },
			});

			const cat = await controls.commands(agent.id);
			expect(cat.runnable).toBe(true);
			for (const name of nativeBuiltins) {
				if (harness === "pi" && name === "context") continue;
				const entry = cat.commands.find((c) => c.name === name);
				expect(entry?.terminalOnly).toBeUndefined();
				expect(entry?.dialog).toBeUndefined();
			}
			if (harness === "omp") {
				expect(
					cat.commands.find((c) => c.name === "restart")?.terminalOnly,
				).toBe(true);
			} else {
				expect(cat.commands.find((c) => c.name === "quit")?.terminalOnly).toBe(
					true,
				);
			}

			const renameCmd =
				harness === "omp" ? "/rename My Session" : "/name My Session";
			expect(await controls.run(agent, renameCmd)).toMatchObject({
				result: "ok",
				via: "extension",
			});
			expect(asked.at(-1)).toMatchObject({ kind: "builtin", line: renameCmd });

			agent.status = "busy";
			expect(await controls.run(agent, "/session")).toMatchObject({
				result: "ok",
				via: "extension",
			});
			expect(await controls.run(agent, "/compact")).toMatchObject({
				result: "busy",
			});
			if (harness === "omp") {
				expect(await controls.run(agent, "/context")).toMatchObject({
					result: "ok",
					via: "extension",
				});
				expect(await controls.run(agent, "/goal status")).toMatchObject({
					result: "ok",
				});
				expect(await controls.run(agent, "/goal ship it")).toMatchObject({
					result: "busy",
				});
				expect(await controls.run(agent, "/jobs")).toMatchObject({
					result: "ok",
				});
				expect(await controls.run(agent, "/jobs kill all")).toMatchObject({
					result: "busy",
				});
			}
		}
	});
});
