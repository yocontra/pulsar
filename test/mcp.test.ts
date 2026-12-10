import {
	afterAll,
	beforeAll,
	describe,
	expect,
	setDefaultTimeout,
	test,
} from "bun:test";

// Each test starts real MCP server processes (about a second each).
setDefaultTimeout(20_000);

import { mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import {
	LoggingMessageNotificationSchema,
	ResourceUpdatedNotificationSchema,
} from "@modelcontextprotocol/sdk/types.js";
import type { Daemon } from "../src/daemon.ts";
import { claudeSessionDir } from "../src/harnesses/claude-subagents.ts";
import {
	agentClient,
	registration,
	restoreEnv,
	startDaemon,
	until,
} from "./helpers.ts";
import { writeClaudeSub } from "./subagent-fixtures.ts";

/** A folder that exists on every platform (no /tmp on Windows). */
const TMP = tmpdir();

const cli = join(import.meta.dir, "..", "src", "cli.ts");
let daemon: Daemon;
let home: string;
let cleanup: () => void;
const clients: Client[] = [];

async function mcpClient(harness: string, cwd: string, sessionId: string) {
	const transport = new StdioClientTransport({
		command: "node",
		args: [cli, "mcp"],
		cwd,
		env: {
			...(process.env as Record<string, string>),
			PULSAR_HOME: home,
			PULSAR_HARNESS: harness,
			PULSAR_SESSION_ID: sessionId,
		},
		stderr: "ignore",
	});
	const client = new Client({ name: "pulsar-test", version: "0.0.0" });
	await client.connect(transport);
	clients.push(client);
	return client;
}

function textOf(result: unknown): string {
	const content = (
		result as { content: Array<{ type: string; text?: string }> }
	).content;
	return content.map((c) => c.text ?? "").join("\n");
}

beforeAll(async () => {
	({ daemon, home, cleanup } = await startDaemon());
});

afterAll(async () => {
	for (const c of clients) await c.close();
	await daemon.stop();
	cleanup();
});

describe("MCP server", () => {
	test("exposes the tools with instructions", async () => {
		const a = await mcpClient("codex", TMP, "mcp-a");
		const tools = (await a.listTools()).tools.map((t) => t.name).sort();
		expect(tools).toEqual([
			"inbox",
			"inspect_agent",
			"lane",
			"list_agents",
			"manage_agent",
			"respond",
			"schedule",
			"send",
			"set_identity",
			"wait",
		]);
		expect(a.getInstructions()).toContain("Pulsar connects you");
		// `list_agents question=` looks up without sending anything.
		const who = (await a.callTool({
			name: "list_agents",
			arguments: { question: "who is editing src/nowhere.ts" },
		})) as { content: Array<{ text: string }> };
		expect(who.content[0]!.text).toContain("Nobody matches");
	});

	test("two harnesses find each other, tag, multicast and reply", async () => {
		const codex = await mcpClient("codex", TMP, "mcp-codex");
		const copilot = await mcpClient("copilot", TMP, "mcp-copilot");

		const who = textOf(
			await codex.callTool({ name: "set_identity", arguments: {} }),
		);
		expect(who).toContain("codex@");

		await copilot.callTool({
			name: "set_identity",
			arguments: { tags_add: ["workstream:docs"] },
		});
		const listed = textOf(
			await codex.callTool({
				name: "list_agents",
				arguments: { selector: "select:workstream=docs" },
			}),
		);
		expect(listed).toContain("copilot@");

		const sent = textOf(
			await codex.callTool({
				name: "send",
				arguments: {
					to: "select:workstream=docs",
					body: "can you review the README?",
				},
			}),
		);
		expect(sent).toMatch(/Sent m_\w+ to 1 agent/);
		const id = /Sent (m_\w+)/.exec(sent)![1]!;

		const inbox = textOf(
			await copilot.callTool({ name: "inbox", arguments: {} }),
		);
		expect(inbox).toContain("can you review the README?");

		await copilot.callTool({
			name: "respond",
			arguments: { message_id: id, state: "reply", text: "on it" },
		});
		const back = textOf(await codex.callTool({ name: "inbox", arguments: {} }));
		expect(back).toContain("on it");
	});

	test("errors come back as tool errors, not crashes", async () => {
		const a = await mcpClient("codex", TMP, "mcp-err");
		const r = (await a.callTool({
			name: "send",
			arguments: { to: "select:project=nobody", body: "x" },
		})) as { isError?: boolean };
		expect(r.isError).toBe(true);
		expect(textOf(r)).toContain("no live agent");
	});

	test("unread note is appended for pull-only agents", async () => {
		const sender = await mcpClient("codex", TMP, "mcp-s");
		const pull = await mcpClient("cursor", TMP, "mcp-p");
		const pullName = /You are (\S+)/.exec(
			textOf(await pull.callTool({ name: "set_identity", arguments: {} })),
		)![1]!;
		await sender.callTool({
			name: "send",
			arguments: { to: pullName, body: "heads up" },
		});
		const listed = textOf(
			await pull.callTool({ name: "list_agents", arguments: {} }),
		);
		expect(listed).toContain("1 unread Pulsar message");
		// Not repeated while the count is the same.
		const again = textOf(
			await pull.callTool({ name: "list_agents", arguments: {} }),
		);
		expect(again).not.toContain("unread Pulsar message");
		// Reading the inbox, then one new message: the count is 1 again, but
		// it is news, so the note comes back.
		await pull.callTool({ name: "inbox", arguments: {} });
		await sender.callTool({
			name: "send",
			arguments: { to: pullName, body: "one more" },
		});
		const after = textOf(
			await pull.callTool({ name: "list_agents", arguments: {} }),
		);
		expect(after).toContain("1 unread Pulsar message");
	});

	test("OpenCode: one shared server, one agent per session (from _meta)", async () => {
		const oc = await mcpClient("opencode", TMP, "");
		const who = async (sid: string) =>
			textOf(
				await oc.callTool({
					name: "set_identity",
					arguments: {},
					_meta: { "ai.opencode/sessionID": sid },
				}),
			);
		const a = await who("ses_aaa");
		const b = await who("ses_bbb");
		expect(a).toContain("opencode:ses_aaa");
		expect(b).toContain("opencode:ses_bbb");
		expect(daemon.live().filter((x) => x.harness === "opencode")).toHaveLength(
			2,
		);
		expect(
			textOf(await oc.callTool({ name: "set_identity", arguments: {} })),
		).toContain("did not identify the calling session");
	});

	test("Codex: a provider thread ID binds a nested child under its verified root", async () => {
		const ids = [
			"00000000-0000-0000-0000-000000000011",
			"00000000-0000-0000-0000-000000000012",
			"00000000-0000-0000-0000-000000000013",
			"00000000-0000-0000-0000-000000000014",
		];
		const root = join(home, "codex-child-test");
		const day = join(root, "sessions", "2026", "11", "25");
		mkdirSync(day, { recursive: true });
		for (const [i, id] of ids.entries()) {
			const source = i
				? {
						subagent: {
							thread_spawn: { parent_thread_id: ids[i === 3 ? 1 : i - 1] },
						},
					}
				: "cli";
			writeFileSync(
				join(day, `rollout-2026-11-25T00-00-00-${id}.jsonl`),
				`${JSON.stringify({
					type: "session_meta",
					payload: {
						id,
						cwd: TMP,
						source: i === 2 ? "subagent" : source,
						parent_thread_id: i === 2 ? ids[1] : undefined,
					},
				})}\n`,
			);
		}
		const previousHome = process.env.CODEX_HOME;
		process.env.CODEX_HOME = root;
		try {
			const cx = await mcpClient("codex", TMP, ids[0]!);
			const invoke = (threadId: string) =>
				cx.callTool({
					name: "set_identity",
					arguments: {},
					_meta: { threadId, sessionId: "native-host-session" },
				});
			const child = textOf(await invoke(ids[2]!));
			expect(child).toContain(`codex:${ids[0]}/sub:${ids[2]}`);
			expect(daemon.service.registry.get(`codex:${ids[2]}`)).toBeUndefined();
			const shell = await agentClient(
				registration({
					role: "cli",
					harness: "codex",
					sessionId: ids[2]!,
				}),
			);
			try {
				expect(shell.agent.id).toBe(`codex:${ids[0]}/sub:${ids[2]}`);
				expect(daemon.service.registry.get(`codex:${ids[2]}`)).toBeUndefined();
			} finally {
				shell.client.close();
			}

			expect(textOf(await invoke("unverified"))).toContain(
				"valid invoking thread ID",
			);
			const legacy = textOf(
				await cx.callTool({ name: "set_identity", arguments: {} }),
			);
			expect(legacy).toContain(`codex:${ids[0]}`);
			expect(legacy).not.toContain("/sub:");
			const from = ids[2]!;
			const to = ids[3]!;
			const address = `agent:codex:${ids[0]}/sub:${to}`;
			expect(textOf(await invoke(to))).toContain(address);
			const send = textOf(
				await cx.callTool({
					name: "send",
					arguments: { to: address, body: "Sibling delivery test" },
					_meta: { threadId: from },
				}),
			);
			expect(send).toMatch(/Sent m_\w+ to 1 agent/);
			const inbox = async (threadId: string) =>
				textOf(
					await cx.callTool({
						name: "inbox",
						arguments: {},
						_meta: { threadId },
					}),
				);
			expect(await inbox(ids[0]!)).not.toContain("Sibling delivery test");
			expect(await inbox(ids[1]!)).not.toContain("Sibling delivery test");
			expect(await inbox(to)).toContain("Sibling delivery test");
		} finally {
			restoreEnv("CODEX_HOME", previousHome);
		}
	});

	test("the MCP wait tool observes an unaddressable child by exact ID before the first scan", async () => {
		const old = process.env.CLAUDE_CONFIG_DIR;
		process.env.CLAUDE_CONFIG_DIR = join(home, "child-wait");
		const sid = "c44d5933-132e-4501-a2a3-55550247bc88";
		try {
			const parent = await mcpClient("claude", home, sid);
			await parent.callTool({ name: "set_identity", arguments: {} });
			const observer = await mcpClient("codex", home, "mcp-child-wait");
			const parentId = `claude:${sid}`;
			const childId = `${parentId}/sub:abced1`;
			const folder = claudeSessionDir(
				daemon.service.registry.get(parentId)!.cwd,
				sid,
			)!;
			writeClaudeSub(folder, "abced1", { agentType: "MCP worker" });
			const result = observer.callTool({
				name: "wait",
				arguments: {
					for: `idle:agent:${daemon.service.machineId}/${childId}`,
					timeout_seconds: 5,
				},
			});
			await until(() => daemon.service.waiters.size === 1);
			writeClaudeSub(folder, "abced1", {
				agentType: "MCP worker",
				finished: true,
			});
			await daemon.service.subagents.refresh(parentId);
			expect(textOf(await result)).toContain(
				"MCP worker is gone (its session ended).",
			);
		} finally {
			restoreEnv("CLAUDE_CONFIG_DIR", old);
		}
	});

	test("Claude: invalid injected proof refuses the tool instead of using the parent", async () => {
		const cx = await mcpClient("claude", TMP, "claude-proof-parent");
		const result = await cx.callTool({
			name: "set_identity",
			arguments: { sourceProof: "not-a-proof" },
		});
		expect(result.isError).toBe(true);
		expect(textOf(result)).toContain("Invalid Claude child tool proof");
	});

	test("list_agents omits self footer and pushed messages skip duplicate log notices", async () => {
		const sender = await mcpClient("codex", TMP, "mcp-notice-sender");
		const pushed = await mcpClient("codex", TMP, "mcp-notice-push");
		const pulled = await mcpClient("copilot", TMP, "mcp-notice-pull");

		const pushWho = textOf(
			await pushed.callTool({ name: "set_identity", arguments: {} }),
		);
		const pushId = /\(([^)]+)\)/.exec(pushWho)![1]!;
		daemon.service.registry.get(pushId.replace(/^agent:/, ""))!.reach = "push";

		const pullWho = textOf(
			await pulled.callTool({ name: "set_identity", arguments: {} }),
		);
		const pullId = /\(([^)]+)\)/.exec(pullWho)![1]!;

		const listed = textOf(
			await sender.callTool({ name: "list_agents", arguments: {} }),
		);
		expect(listed).not.toContain("You are ");

		const pushLogs: string[] = [];
		const pushUpdates: string[] = [];
		pushed.setNotificationHandler(LoggingMessageNotificationSchema, (n) => {
			pushLogs.push(String(n.params.data));
		});
		pushed.setNotificationHandler(ResourceUpdatedNotificationSchema, (n) => {
			pushUpdates.push(n.params.uri);
		});

		const pullLogs: string[] = [];
		pulled.setNotificationHandler(LoggingMessageNotificationSchema, (n) => {
			pullLogs.push(String(n.params.data));
		});

		await sender.callTool({
			name: "send",
			arguments: { to: pushId, body: "direct push" },
		});
		await until(() => pushUpdates.length >= 1);

		await sender.callTool({
			name: "send",
			arguments: { to: pushId, body: "low priority note", priority: "fyi" },
		});
		await until(() => pushLogs.length === 1 && pushUpdates.length >= 2);
		expect(pushLogs).toHaveLength(1);
		expect(pushLogs[0]).toContain("low priority note");

		await sender.callTool({
			name: "send",
			arguments: { to: pullId, body: "pull inbox note" },
		});
		await until(() => pullLogs.length === 1);
		expect(pullLogs[0]).toContain("pull inbox note");
	});
});
