import {
	afterAll,
	beforeAll,
	describe,
	expect,
	setDefaultTimeout,
	test,
} from "bun:test";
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
import { restoreEnv, startDaemon, until } from "./helpers.ts";
import { writeClaudeSub } from "./subagent-fixtures.ts";

setDefaultTimeout(20_000);
const TMP = tmpdir();
const cli = join(import.meta.dir, "..", "src", "cli.ts");
let [daemon, home, cleanup]: [Daemon, string, () => void] = [
	undefined!,
	"",
	() => {},
];
const clients: Client[] = [];

async function mcpClient(harness: string, cwd: string, sessionId: string) {
	const client = new Client({ name: "pulsar-test", version: "0.0.0" });
	await client.connect(
		new StdioClientTransport({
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
		}),
	);
	clients.push(client);
	return client;
}

const textOf = (r: unknown) =>
	(r as { content: Array<{ text?: string }> }).content
		.map((c) => c.text ?? "")
		.join("\n");
const call = (
	c: Client,
	name: string,
	args: Record<string, unknown> = {},
	_meta?: Record<string, unknown>,
) =>
	c
		.callTool({ name, arguments: args, ...(_meta ? { _meta } : {}) })
		.then(textOf);

beforeAll(async () => {
	({ daemon, home, cleanup } = await startDaemon());
});
afterAll(async () => {
	for (const c of clients) await c.close();
	await daemon.stop();
	cleanup();
});

describe("MCP server", () => {
	test("multicast, reply, error & pull-only unread note", async () => {
		const [codex, copilot] = [
			await mcpClient("codex", TMP, "mcp-codex"),
			await mcpClient("copilot", TMP, "mcp-copilot"),
		];
		expect(await call(codex, "set_identity")).toContain("codex@");

		await call(copilot, "set_identity", { tags_add: ["workstream:docs"] });
		expect(
			await call(codex, "list_agents", { selector: "select:workstream=docs" }),
		).toContain("copilot@");
		const sent = await call(codex, "send", {
			to: "select:workstream=docs",
			body: "review README?",
		});
		const id = /Sent (m_\w+)/.exec(sent)![1]!;
		expect(await call(copilot, "inbox")).toContain("review README?");
		await call(copilot, "respond", {
			message_id: id,
			state: "reply",
			text: "on it",
		});
		expect(await call(codex, "inbox")).toContain("on it");

		const errRes = (await codex.callTool({
			name: "send",
			arguments: { to: "select:project=nobody", body: "x" },
		})) as { isError?: boolean };
		expect([errRes.isError, textOf(errRes)]).toEqual([
			true,
			expect.stringContaining("no live agent"),
		]);

		const pull = await mcpClient("cursor", TMP, "mcp-p");
		const pullName = /You are (\S+)/.exec(
			await call(pull, "set_identity"),
		)![1]!;
		await call(codex, "send", { to: pullName, body: "heads up" });
		expect(await call(pull, "list_agents")).toContain(
			"1 unread Pulsar message",
		);
		expect(await call(pull, "list_agents")).not.toContain(
			"unread Pulsar message",
		);
	});

	test("OpenCode per-session & Codex thread-scoped child identity", async () => {
		const oc = await mcpClient("opencode", TMP, "");
		expect(
			await call(
				oc,
				"set_identity",
				{},
				{ "ai.opencode/sessionID": "ses_aaa" },
			),
		).toContain("opencode:ses_aaa");
		expect(
			await call(
				oc,
				"set_identity",
				{},
				{ "ai.opencode/sessionID": "ses_bbb" },
			),
		).toContain("opencode:ses_bbb");
		expect(daemon.live().filter((x) => x.harness === "opencode")).toHaveLength(
			2,
		);
		expect(await call(oc, "set_identity")).toContain(
			"did not identify the calling session",
		);

		const ids = [11, 12, 13, 14].map(
			(n) => `00000000-0000-0000-0000-0000000000${n}`,
		);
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
				`${JSON.stringify({ type: "session_meta", payload: { id, cwd: TMP, source: i === 2 ? "subagent" : source, parent_thread_id: i === 2 ? ids[1] : undefined } })}\n`,
			);
		}
		const prevHome = process.env.CODEX_HOME;
		process.env.CODEX_HOME = root;
		try {
			const cx = await mcpClient("codex", TMP, ids[0]!);
			const invoke = (threadId: string) =>
				call(
					cx,
					"set_identity",
					{},
					{ threadId, sessionId: "native-host-session" },
				);
			expect(await invoke(ids[2]!)).toContain(`codex:${ids[0]}/sub:${ids[2]}`);
			expect(await invoke("unverified")).toContain("valid invoking thread ID");
			const address = `agent:codex:${ids[0]}/sub:${ids[3]}`;
			expect(await invoke(ids[3]!)).toContain(address);
			expect(
				await call(
					cx,
					"send",
					{ to: address, body: "Sibling delivery" },
					{ threadId: ids[2]! },
				),
			).toMatch(/Sent m_\w+ to 1 agent/);
			expect(await call(cx, "inbox", {}, { threadId: ids[0]! })).not.toContain(
				"Sibling delivery",
			);
			expect(await call(cx, "inbox", {}, { threadId: ids[3]! })).toContain(
				"Sibling delivery",
			);
		} finally {
			restoreEnv("CODEX_HOME", prevHome);
		}
	});

	test("Claude child wait & push/resource notifications", async () => {
		const old = process.env.CLAUDE_CONFIG_DIR;
		process.env.CLAUDE_CONFIG_DIR = join(home, "child-wait");
		const sid = "c44d5933-132e-4501-a2a3-55550247bc88";
		try {
			const [parent, observer] = [
				await mcpClient("claude", home, sid),
				await mcpClient("codex", home, "mcp-child-wait"),
			];
			await call(parent, "set_identity");
			const parentId = `claude:${sid}`;
			const folder = claudeSessionDir(
				daemon.service.registry.get(parentId)!.cwd,
				sid,
			)!;
			writeClaudeSub(folder, "abced1", { agentType: "MCP worker" });
			const waitP = call(observer, "wait", {
				for: `idle:agent:${daemon.service.machineId}/${parentId}/sub:abced1`,
				timeout_seconds: 5,
			});
			await until(() => daemon.service.waiters.size === 1);
			writeClaudeSub(folder, "abced1", {
				agentType: "MCP worker",
				finished: true,
			});
			await daemon.service.subagents.refresh(parentId);
			expect(await waitP).toContain("MCP worker is gone (its session ended).");
		} finally {
			restoreEnv("CLAUDE_CONFIG_DIR", old);
		}

		const [sender, pushed] = [
			await mcpClient("codex", TMP, "mcp-s"),
			await mcpClient("codex", TMP, "mcp-push"),
		];
		const pushId = /\(([^)]+)\)/.exec(await call(pushed, "set_identity"))![1]!;
		daemon.service.registry.get(pushId.replace(/^agent:/, ""))!.reach = "push";
		const [pushLogs, pushUpdates]: [string[], string[]] = [[], []];
		pushed.setNotificationHandler(LoggingMessageNotificationSchema, (n) => {
			pushLogs.push(String(n.params.data));
		});
		pushed.setNotificationHandler(ResourceUpdatedNotificationSchema, (n) => {
			pushUpdates.push(n.params.uri);
		});
		await call(sender, "send", {
			to: pushId,
			body: "low priority note",
			priority: "fyi",
		});
		await until(() => pushLogs.length === 1 && pushUpdates.length >= 1);
		expect(pushLogs[0]).toContain("low priority note");
	});
});
