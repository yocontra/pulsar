import { describe, expect, test } from "bun:test";
import { runPluginConformance } from "../src/conformance.ts";
import {
	definePlugin,
	HTTP_ROUTE,
	MCP_TOOL,
	MESSAGE_HOOK,
	POOL,
} from "../src/plugin-sdk.ts";

describe("pulsar/conformance harness", () => {
	test("accepts a well-formed plugin with MCP_TOOL, MESSAGE_HOOK, HTTP_ROUTE, POOL, and cleanup", async () => {
		let cleaned = false;
		const plugin = definePlugin({
			id: "good-plugin",
			name: "Good Plugin",
			version: "1.0.0",
			description: "Conforms to all Pulsar contracts",
			commands: [
				{
					name: "good",
					synopsis: "good",
					summary: "Run good command",
					usage: "usage: pulsar good",
					run: () => 0,
				},
			],
			daemon(ctx) {
				const offTool = ctx.contribute(MCP_TOOL, {
					name: "hello",
					title: "Hello",
					description: "Says hello",
					inputSchema: {
						type: "object",
						properties: { name: { type: "string" } },
						required: ["name"],
					},
					access: "agent",
					handler: (args) => ({ hello: args.name }),
				});
				const offHook = ctx.contribute(MESSAGE_HOOK, (msg) => ({
					action: "modify",
					body: msg.body,
					labels: { seen: "1" },
				}));
				const offRoute = ctx.contribute(HTTP_ROUTE, {
					prefix: "/good",
					fetch: () => new Response("ok"),
				});
				const offPool = ctx.contribute(POOL, {
					machineId: "good:1",
					agents: () => [],
					get: () => undefined,
					machines: () => [],
					machine: () => undefined,
					version: () => 0,
					enqueue: () => ({ state: "queued", detail: null, via: "pool" }),
					ask: async () => ({ answers: [], missing: [] }),
					sender: () => null,
					transcripts: {
						page: async () => ({}),
						image: async () => ({}),
						subscribe: () => () => {},
					},
					approvals: {
						approval: () => null,
						pendingFor: () => [],
						options: async () => ({}),
						decide: async () => ({}),
					},
				});
				return () => {
					offTool();
					offHook();
					offRoute();
					offPool();
					cleaned = true;
				};
			},
		});

		const res = await runPluginConformance(plugin);
		expect(res.ok).toBe(true);
		expect(res.issues).toEqual([]);
		expect(res.checksPassed).toBeGreaterThanOrEqual(6);
		expect(cleaned).toBe(true);
	});

	test("reports errors for invalid id, MCP_TOOL, MESSAGE_HOOK, HTTP_ROUTE, POOL, and cleanup", async () => {
		const broken = definePlugin({
			id: "core", // reserved
			daemon(ctx) {
				ctx.contribute(MCP_TOOL, {
					name: "",
					title: "",
					description: "",
					inputSchema: { type: "string" },
					access: "superuser" as never,
					handler: null as never,
				});
				ctx.contribute(MESSAGE_HOOK, () => ({
					action: "explode" as never,
				}));
				ctx.contribute(HTTP_ROUTE, {
					prefix: "no-leading-slash",
					maxBodyBytes: -5,
					fetch: null as never,
				});
				ctx.contribute(POOL, {
					machineId: 123,
				} as never);
				return () => {
					throw new Error("cleanup boom");
				};
			},
		});

		const res = await runPluginConformance(broken);
		expect(res.ok).toBe(false);
		const checks = new Set(res.issues.map((i) => i.check));
		expect(checks.has("id")).toBe(true);
		expect(checks.has("mcp_tool")).toBe(true);
		expect(checks.has("message_hook")).toBe(true);
		expect(checks.has("http_route")).toBe(true);
		expect(checks.has("pool")).toBe(true);
		expect(checks.has("cleanup")).toBe(true);
	});
});
