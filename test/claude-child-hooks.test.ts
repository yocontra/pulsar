import { expect, test } from "bun:test";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { claudeSessionDir } from "../src/harnesses/claude-subagents.ts";
import { claudeSessionHook } from "../src/hook.ts";
import { socketPathFor } from "../src/paths.ts";
import {
	agentClient,
	registration,
	rejectionOf,
	restoreEnv,
	startDaemon,
} from "./helpers.ts";
import { writeClaudeSub } from "./subagent-fixtures.ts";

test("Claude subagent hook delivers queued child context, scopes single-use proofs & isolates identity", async () => {
	const { daemon, home, cleanup } = await startDaemon();
	const previous = process.env.CLAUDE_CONFIG_DIR;
	process.env.CLAUDE_CONFIG_DIR = join(home, "claude");
	try {
		const service = daemon.service;
		const sessionId = "00001111-2222-4333-8444-555566667777";
		const cwd = "/work/claude-hook";
		const parent = service.registry.upsert({
			harness: "claude",
			sessionId,
			pid: process.pid,
			cwd,
			name: "Test lead",
			project: null,
			branch: null,
			tags: [],
			meta: {},
			registered: false,
			status: "busy",
		});
		await mkdir(join(home, "claude", "sessions"), { recursive: true });
		await writeFile(
			join(home, "claude", "sessions", `${process.pid}.json`),
			JSON.stringify({ pid: process.pid, sessionId }),
		);
		const folder = claudeSessionDir(cwd, sessionId)!;
		writeClaudeSub(folder, "a1ab", { name: "Probe child", finished: false });
		writeClaudeSub(folder, "a2cd", { name: "Sibling child", finished: false });
		const childId = `${parent.id}/sub:a1ab`;

		let context: string[] = [];
		const hook = (
			event: string,
			key = "a1ab",
			out = (t: string) => {
				context.push(t);
			},
		) =>
			claudeSessionHook(
				JSON.stringify({
					hook_event_name: event,
					session_id: sessionId,
					agent_id: key,
					cwd,
				}),
				async (t) => out(t),
				socketPathFor(home),
				process.pid,
			);

		await service.subagents.refresh(parent.id);
		expect((await service.subagents.get(childId)).messaging.mode).toBe(
			"parent",
		);
		await hook("SubagentStart");
		await service.subagents.refresh(parent.id);
		expect((await service.subagents.get(childId)).messaging).toMatchObject({
			mode: "direct",
			note: expect.stringMatching(/hook/i),
		});
		const child = service.registry.find(childId)!;
		expect(service.registry.view(child).capabilities).toMatchObject({
			stop: false,
			steer: false,
		});
		expect(service.app.views.row(child).canStop).toBe(false);
		expect(
			await service.stopAgent({ kind: "terminal" }, childId),
		).toMatchObject({ result: "unsupported" });

		const sent = await service.app.send(
			{
				kind: "human",
				login: "developer@example.com",
				node: "local",
				verified: true,
				name: "Developer",
			},
			{ ids: [childId], body: "Check the test marker." },
		);
		if (!("receipts" in sent)) throw new Error("missing receipt");
		const receipt = sent.receipts[0]!;
		expect(receipt).toMatchObject({ agentId: childId, state: "queued" });
		await hook("PostToolUse", "a2cd");
		expect(context).toEqual([]);
		await expect(
			hook("PostToolUse", "a1ab", () => {
				throw Error("closed output");
			}),
		).rejects.toThrow("closed output");
		expect(daemon.store.receipt(receipt.messageId, childId)?.state).toBe(
			"queued",
		);
		await hook("PostToolUse");
		expect(context).toHaveLength(1);
		expect(JSON.parse(context[0]!)).toEqual({
			hookSpecificOutput: {
				hookEventName: "PostToolUse",
				additionalContext: expect.stringContaining(
					"[human operator - Developer] Check the test marker.",
				),
			},
		});
		expect(daemon.store.receipt(receipt.messageId, childId)).toMatchObject({
			state: "delivered",
			via: "claude-subagent-hook",
		});

		const basePre = {
			hook_event_name: "PreToolUse",
			session_id: sessionId,
			agent_id: "a1ab",
			cwd,
			tool_name: "mcp__pulsar__respond",
			tool_use_id: "toolu_fixture_test",
			tool_input: {
				message_id: receipt.messageId,
				state: "reply",
				text: "Child answer",
			},
		};
		const checkTool = async (over: Record<string, unknown> = {}) => {
			let out = "";
			await claudeSessionHook(
				JSON.stringify({ ...basePre, ...over }),
				async (v) => {
					out = v;
				},
				socketPathFor(home),
				process.pid,
			);
			return out ? JSON.parse(out).hookSpecificOutput : null;
		};
		const tool = await checkTool();
		const proof = tool.updatedInput.sourceProof;
		expect(tool).toMatchObject({
			hookEventName: "PreToolUse",
			updatedInput: {
				...basePre.tool_input,
				sourceProof: expect.stringMatching(/^[a-f0-9]{64}$/),
			},
		});
		expect(tool.permissionDecision).toBeUndefined();
		expect(await checkTool()).toMatchObject({ permissionDecision: "deny" });
		expect(
			await checkTool({
				tool_use_id: "toolu_unsupported",
				tool_name: "mcp__pulsar__unsupported",
			}),
		).toMatchObject({ permissionDecision: "deny" });

		const hello = registration({
			role: "cli",
			harness: "claude",
			sessionId,
			pid: process.pid,
			cwd,
		});
		const bound = (await agentClient(hello)).client;
		const other = (await agentClient(hello)).client;
		try {
			expect(
				(
					await rejectionOf(
						bound.call("claude.subagent.bind", { proof, tool: "send" }),
					)
				).message,
			).toContain("no valid Claude subagent proof");
			expect(
				await bound.call("claude.subagent.bind", { proof, tool: "respond" }),
			).toMatchObject({ agent: { id: childId } });
			expect(
				(
					await rejectionOf(
						other.call("claude.subagent.bind", { proof, tool: "respond" }),
					)
				).message,
			).toContain("no valid Claude subagent proof");
			expect(
				(
					await rejectionOf(
						bound.call("send", { to: "select:*", body: "Invalid" }),
					)
				).message,
			).toContain("outside this Claude subagent tool proof");
			const answered = await bound.call<{
				message: { fromId: string; fromName: string };
			}>("reply", { messageId: receipt.messageId, body: "Child answer" });
			expect(answered.message).toMatchObject({
				fromId: childId,
				fromName: "Probe child",
			});
			expect(
				(
					await rejectionOf(
						bound.call("reply", {
							messageId: receipt.messageId,
							body: "Duplicate",
						}),
					)
				).message,
			).toContain("already sent its update");
		} finally {
			bound.close();
			other.close();
		}

		const idIn = {
			tool_use_id: "toolu_fixture_identity",
			tool_name: "mcp__pulsar__set_identity",
			tool_input: { name: "Named child", activity: "Checking the fixture" },
		};
		const idTool = await checkTool(idIn);
		const identityRpc = (await agentClient(hello)).client;
		const reopened = (await agentClient(hello)).client;
		try {
			await identityRpc.call("claude.subagent.bind", {
				proof: idTool.updatedInput.sourceProof,
				tool: "set_identity",
			});
			expect(
				await identityRpc.call("set_identity", idIn.tool_input),
			).toMatchObject({
				agent: {
					id: childId,
					name: "named-child",
					activity: "Checking the fixture",
				},
			});
			expect(daemon.store.loadIdentity(childId)).toMatchObject({
				name: "named-child",
				activity: "Checking the fixture",
			});
			expect([
				daemon.store.loadIdentity(parent.id)?.name,
				service.registry.get(parent.id)?.name,
			]).toEqual([undefined, "Test lead"]);
			await service.subagents.refresh(parent.id);
			expect((await service.subagents.get(childId)).name).toBe("named-child");

			const next = await checkTool({
				...idIn,
				tool_use_id: "toolu_read_identity",
				tool_input: {},
			});
			await reopened.call("claude.subagent.bind", {
				proof: next.updatedInput.sourceProof,
				tool: "set_identity",
			});
			expect(await reopened.call("whoami")).toMatchObject({
				agent: { id: childId, name: "named-child" },
			});
		} finally {
			identityRpc.close();
			reopened.close();
		}

		context = [];
		await hook("PostToolUse");
		await hook("SubagentStop");
		await service.subagents.refresh(parent.id);
		expect((await service.subagents.get(childId)).messaging.mode).toBe(
			"parent",
		);
		expect(context).toEqual([]);
	} finally {
		await daemon.stop();
		restoreEnv("CLAUDE_CONFIG_DIR", previous);
		cleanup();
	}
});
