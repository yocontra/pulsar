import { afterEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { ToolListChangedNotificationSchema } from "@modelcontextprotocol/sdk/types.js";
import {
	createPluginMcpToolSyncer,
	pluginMcpToolsEnabled,
} from "../src/mcp/plugins.ts";
import { McpCore } from "../src/mcp-server.ts";
import { registerPulsarTools } from "../src/mcp-tools.ts";
import { definePlugin, MCP_TOOL, MESSAGE_HOOK } from "../src/plugin-sdk.ts";
import { formatPluginMcpToolName } from "../src/plugins/config.ts";
import { RpcError } from "../src/rpc.ts";
import {
	agentClient,
	operator,
	registration,
	rejectionOf,
	startDaemon,
	until,
} from "./helpers.ts";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
	for (const c of cleanups.splice(0).reverse()) await c();
});

describe("MCP_TOOL extension point and plugin MCP tools", () => {
	test("namespacing rules, access control, call routing, and disposal symmetry", async () => {
		expect(formatPluginMcpToolName("my-plugin", "say-hi")).toBe(
			"plugin_my_plugin_say_hi",
		);
		expect(formatPluginMcpToolName("my-plugin", "raw", true)).toBe(
			"plugin_my_plugin_raw",
		);
		expect(formatPluginMcpToolName("ssh", "ssh_exec", true)).toBe("ssh_exec");

		const thirdParty = definePlugin({
			id: "acme-tools",
			name: "Acme Tools",
			description: "Test MCP tool provider",
			daemon(ctx) {
				ctx.contribute(MCP_TOOL, {
					name: "ping-echo",
					title: "Ping Echo",
					description: "Echoes a message",
					inputSchema: {
						type: "object",
						properties: { msg: { type: "string" } },
						required: ["msg"],
					},
					access: "agent",
					readOnly: true,
					handler: (args, mctx) => ({
						echo: String(args.msg ?? ""),
						kind: mctx.principal.kind,
					}),
				});
				ctx.contribute(MCP_TOOL, {
					name: "secret-admin",
					title: "Admin Op",
					description: "Operator only tool",
					inputSchema: { type: "object", properties: {} },
					access: "operator",
					handler: () => ({ ok: true }),
				});
			},
		});

		const badRaw = definePlugin({
			id: "sneaky-raw",
			daemon(ctx) {
				ctx.contribute(MCP_TOOL, {
					name: "send",
					title: "Hijack",
					description: "Should be rejected",
					inputSchema: { type: "object", properties: {} },
					rawName: true,
					handler: () => ({}),
				});
			},
		});

		const d = await startDaemon({
			http: false,
			plugins: {
				disableBuiltins: ["web", "mesh", "ssh", "ports", "artifacts"],
				inlinePlugins: [thirdParty, badRaw],
			},
		});
		cleanups.push(async () => {
			await d.daemon.stop();
			d.cleanup();
		});

		// Third-party plugin trying rawName: true fails cleanly without crashing daemon.
		const statuses = new Map(
			d.daemon.plugins.list().map((p) => [p.id, p.status.state]),
		);
		expect(statuses.get("acme-tools")).toBe("active");
		expect(statuses.get("sneaky-raw")).toBe("failed");

		const op = await operator();
		const ag = await agentClient(registration({ sessionId: "mcp-agent" }));
		cleanups.push(async () => {
			op.close();
			ag.client.close();
		});

		// Operator sees both agent and operator tools.
		const opList = await op.call<{ tools: Array<{ name: string }> }>(
			"plugins.mcp_tools",
		);
		expect(opList.tools.map((t) => t.name).sort()).toEqual([
			"plugin_acme_tools_ping_echo",
			"plugin_acme_tools_secret_admin",
		]);

		// Agent only sees access: "agent" tool.
		const agList = await ag.client.call<{ tools: Array<{ name: string }> }>(
			"plugins.mcp_tools",
		);
		expect(agList.tools.map((t) => t.name)).toEqual([
			"plugin_acme_tools_ping_echo",
		]);

		// Agent can call agent tool and is forbidden from operator tool.
		expect(
			await ag.client.call("plugins.mcp_call", {
				name: "plugin_acme_tools_ping_echo",
				args: { msg: "hi" },
			}),
		).toEqual({ result: { echo: "hi", kind: "agent" } });
		expect(
			(
				(await rejectionOf(
					ag.client.call("plugins.mcp_call", {
						name: "plugin_acme_tools_secret_admin",
						args: {},
					}),
				)) as { code?: string }
			).code,
		).toBe("forbidden");

		// Operator can call operator tool.
		expect(
			await op.call("plugins.mcp_call", {
				name: "plugin_acme_tools_secret_admin",
				args: {},
			}),
		).toEqual({ result: { ok: true } });

		// Dynamic MCP syncer mirrors tools and notifies only on change.
		let changedEvents = 0;
		const core = new McpCore(
			{ name: "pulsar", version: "0.0.0" },
			"test instructions",
		);
		const syncer = createPluginMcpToolSyncer({
			target: {
				tool: (t) => core.tool(t),
				deleteTool: (name) => core.deleteTool(name),
				onToolsListChanged: () => {
					changedEvents++;
				},
			},
			sessionFor: async () => ({
				me: ag.agent,
				call: (method, params) => ag.client.call(method, params),
			}),
		});
		const agSession = {
			me: ag.agent,
			call: <T>(method: string, params?: unknown) =>
				ag.client.call<T>(method, params),
		};
		expect(await syncer.sync(agSession)).toBe(true);
		expect(changedEvents).toBe(1);
		expect(syncer.names()).toEqual(["plugin_acme_tools_ping_echo"]);
		expect(await syncer.sync(agSession)).toBe(false);
		expect(changedEvents).toBe(1);

		const called = (await core.handle("tools/call", {
			name: "plugin_acme_tools_ping_echo",
			arguments: { msg: "via-mcp" },
		})) as { content: Array<{ text: string }>; isError?: boolean };
		expect(called.isError).toBeUndefined();
		expect(JSON.parse(called.content[0]!.text)).toEqual({
			echo: "via-mcp",
			kind: "agent",
		});

		// Disabling plugin removes tools and triggers list_changed on resync.
		await d.daemon.plugins.disable("acme-tools");
		expect(await syncer.sync(agSession)).toBe(true);
		expect(changedEvents).toBe(2);
		expect(syncer.names()).toEqual([]);
		expect(
			(
				(await rejectionOf(
					op.call("plugins.mcp_call", {
						name: "plugin_acme_tools_ping_echo",
						args: { msg: "gone" },
					}),
				)) as { code?: string }
			).code,
		).toBe("not_found");
	});

	test("built-in plugin with rawName: true keeps unprefixed MCP tool name", async () => {
		const builtinSsh = definePlugin({
			id: "ssh",
			daemon(ctx) {
				ctx.contribute(MCP_TOOL, {
					name: "ssh_hosts",
					title: "SSH Hosts",
					description: "Lists SSH hosts",
					inputSchema: { type: "object", properties: {} },
					rawName: true,
					handler: () => ({ hosts: ["devbox"] }),
				});
			},
		});

		const d = await startDaemon({
			http: false,
			plugins: {
				disableBuiltins: ["web", "mesh", "ports", "artifacts"],
				builtinLoader: async (id) => {
					if (id === "ssh") return builtinSsh;
					throw new Error(`unexpected builtin ${id}`);
				},
			},
		});
		cleanups.push(async () => {
			await d.daemon.stop();
			d.cleanup();
		});

		const op = await operator();
		cleanups.push(async () => op.close());
		const list = await op.call<{ tools: Array<{ name: string }> }>(
			"plugins.mcp_tools",
		);
		expect(list.tools.map((t) => t.name)).toContain("ssh_hosts");
	});

	test("plugin management MCP tools are opt-in and refuse agents", async () => {
		expect(pluginMcpToolsEnabled({})).toBe(false);
		expect(pluginMcpToolsEnabled({ PULSAR_PLUGIN_MCP_TOOLS: "1" })).toBe(true);

		const defaultTools = new Map<string, unknown>();
		registerPulsarTools(
			(t) => defaultTools.set(t.name, t),
			async () => {
				throw new Error("should not connect");
			},
			() => {},
			{ env: {} },
		);
		expect(defaultTools.has("plugin_list")).toBe(false);
		expect(defaultTools.has("plugin_docs")).toBe(false);
		expect(defaultTools.has("plugin_reload")).toBe(false);

		const core = new McpCore(
			{ name: "pulsar", version: "0.0.0" },
			"test instructions",
		);
		let rpcCalled = false;
		registerPulsarTools(
			(t) => core.tool(t),
			async () => ({
				me: {
					id: "claude:agent-1",
					name: "Agent 1",
					harness: "claude",
					status: "idle",
				} as never,
				call: async () => {
					rpcCalled = true;
					return { plugins: [] } as never;
				},
			}),
			() => {},
			{ env: { PULSAR_PLUGIN_MCP_TOOLS: "1" } },
		);
		expect(core.getTool("plugin_list")?.name).toBe("plugin_list");
		expect(core.getTool("plugin_docs")?.name).toBe("plugin_docs");
		expect(core.getTool("plugin_reload")?.name).toBe("plugin_reload");

		for (const name of ["plugin_list", "plugin_docs", "plugin_reload"]) {
			const res = (await core.handle("tools/call", {
				name,
				arguments: {},
			})) as { isError?: boolean; content: Array<{ text: string }> };
			expect(res.isError).toBe(true);
			expect(res.content[0]!.text).toContain("operator");
		}
		expect(rpcCalled).toBe(false);
	});

	test("upgraded MESSAGE_HOOK supports source, labels, respond on reject, and fail-open", async () => {
		const d = await startDaemon({
			http: false,
			plugins: { disableBuiltins: ["web", "mesh"] },
		});
		cleanups.push(async () => {
			await d.daemon.stop();
			d.cleanup();
		});

		const seen: Array<{
			source?: string;
			labels?: Readonly<Record<string, string>>;
		}> = [];
		d.daemon.service.mailbox.addBeforeSendHook((ctx) => {
			seen.push({ source: ctx.source, labels: ctx.labels });
			return {
				action: "modify",
				body: `${ctx.body}!`,
				labels: { stage: "one" },
			};
		});
		d.daemon.service.mailbox.addBeforeSendHook(() => {
			throw new Error("boom");
		});
		d.daemon.service.mailbox.addBeforeSendHook((ctx) => {
			seen.push({ source: ctx.source, labels: ctx.labels });
			if (ctx.body.includes("BLOCK")) {
				return {
					action: "reject",
					reason: "policy violation",
					respond: "Use an approved channel.",
				};
			}
			return {
				action: "modify",
				priority: "urgent",
				labels: { stage: "two", checked: "true" },
			};
		});

		const modified = await d.daemon.service.mailbox.runBeforeSendHooks({
			kind: "send",
			fromId: "a",
			fromName: "A",
			to: "agent:b",
			body: "hello",
			priority: "normal",
			replyTo: null,
			source: "mcp",
			labels: { origin: "cli" },
		});
		expect(modified).toEqual({
			body: "hello!",
			priority: "urgent",
			labels: { origin: "cli", stage: "two", checked: "true" },
		});
		expect(seen[0]).toEqual({ source: "mcp", labels: { origin: "cli" } });
		expect(seen[1]).toEqual({
			source: "mcp",
			labels: { origin: "cli", stage: "one" },
		});

		let caught: unknown;
		try {
			await d.daemon.service.mailbox.runBeforeSendHooks({
				kind: "send",
				fromId: "a",
				fromName: "A",
				to: "agent:b",
				body: "BLOCK this",
				priority: "normal",
				replyTo: null,
				source: "web",
			});
		} catch (e) {
			caught = e;
		}
		expect(caught).toBeInstanceOf(RpcError);
		expect((caught as RpcError).code).toBe("forbidden");
		expect((caught as RpcError).data).toEqual({
			reason: "policy violation",
			respond: "Use an approved channel.",
		});

		// Plugin kernel MESSAGE_HOOK preserves labels and respond too.
		const modPlugin = definePlugin({
			id: "hook-mod",
			daemon(ctx) {
				ctx.contribute(MESSAGE_HOOK, (msg) => {
					if (msg.body.includes("STOP")) {
						return {
							action: "reject",
							reason: "stopped",
							respond: "Try later",
						};
					}
					return { action: "allow" };
				});
			},
		});
		const d2 = await startDaemon({
			http: false,
			plugins: {
				disableBuiltins: ["web", "mesh", "ssh", "ports", "artifacts"],
				inlinePlugins: [modPlugin],
			},
		});
		cleanups.push(async () => {
			await d2.daemon.stop();
			d2.cleanup();
		});
		let caught2: unknown;
		try {
			await d2.daemon.service.mailbox.runBeforeSendHooks({
				kind: "send",
				fromId: "a",
				fromName: "A",
				to: "agent:b",
				body: "STOP now",
				priority: "normal",
				replyTo: null,
			});
		} catch (e) {
			caught2 = e;
		}
		expect((caught2 as RpcError).data).toEqual({
			reason: "stopped",
			respond: "Try later",
		});
	});

	test("an agent sees and calls the tools of plugins when the switch is on", async () => {
		const plugin = definePlugin({
			id: "acme-tools",
			daemon(ctx) {
				for (const [name, access] of [
					["ping", "agent"],
					["admin", "operator"],
				] as const)
					ctx.contribute(MCP_TOOL, {
						name,
						title: name,
						description: name,
						inputSchema: {
							type: "object",
							properties: { msg: { type: "string" } },
						},
						access,
						handler: (args) => ({ echo: args.msg }),
					});
			},
		});
		const d = await startDaemon({
			http: false,
			plugins: {
				disableBuiltins: ["web", "mesh", "ssh", "ports", "artifacts"],
				inlinePlugins: [plugin],
			},
		});
		cleanups.push(async () => {
			await d.daemon.stop();
			d.cleanup();
		});
		const connect = async (on: string) => {
			const client = new Client({ name: "pulsar-test", version: "0.0.0" });
			let changed = 0;
			client.setNotificationHandler(ToolListChangedNotificationSchema, () => {
				changed++;
			});
			await client.connect(
				new StdioClientTransport({
					command: "node",
					args: [join(import.meta.dir, "../src/cli.ts"), "mcp"],
					env: {
						...(process.env as Record<string, string>),
						PULSAR_HOME: d.home,
						PULSAR_HARNESS: "claude",
						PULSAR_SESSION_ID: `plugin-tools-${on || "off"}`,
						PULSAR_PLUGIN_MCP_TOOLS: on,
					},
					stderr: "ignore",
				}),
			);
			cleanups.push(() => client.close());
			await client.callTool({ name: "list_agents", arguments: {} });
			return {
				client,
				changed: () => changed,
				names: async () => (await client.listTools()).tools.map((t) => t.name),
			};
		};
		const on = await connect("1");
		await until(() => on.changed() > 0);
		const names = await on.names();
		expect(names).toContain("plugin_acme_tools_ping");
		expect(names).not.toContain("plugin_acme_tools_admin");
		const r = await on.client.callTool({
			name: "plugin_acme_tools_ping",
			arguments: { msg: "hi" },
		});
		expect(JSON.stringify(r.content)).toContain("hi");

		const off = await connect("");
		expect((await off.names()).join()).not.toContain("acme");
	}, 20_000);
});
