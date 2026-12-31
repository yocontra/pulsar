import { afterEach, describe, expect, test } from "bun:test";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { runPluginConformance } from "../src/conformance.ts";
import type {
	ExtensionPoint,
	PluginContext,
	PluginId,
	ServiceToken,
} from "../src/plugin-sdk.ts";
import {
	CLI_COMMAND,
	HTTP_ROUTE,
	type HttpRouteContribution,
	MCP_TOOL,
	type McpToolContribution,
	type PluginCommand,
	type PluginPrincipal,
	RPC,
	type RpcContribution,
} from "../src/plugin-sdk.ts";
import {
	assertLoopbackTargetUrl,
	PortForwardRegistry,
	PortValidationError,
	parseLoopbackHost,
	parseTargetPort,
	portsPlugin,
	stripUpstreamRequestHeaders,
} from "../src/plugins/builtin/ports/daemon.ts";
import { until } from "./helpers.ts";

function makePluginCtx(
	id: string,
	config: Record<string, unknown>,
	events: Array<{ event: string; data: unknown }>,
): PluginContext {
	const store = new Map<string, string>();
	return {
		id: id as PluginId,
		config: Object.freeze({ ...config }),
		machine: "test-machine",
		machineId: "m_test",
		version: "0.0.0-test",
		log: () => {},
		contribute: () => () => {},
		observe: (_point: ExtensionPoint<unknown>, fn) => {
			fn([]);
			return () => {};
		},
		service:
			<T>(_token: ServiceToken<T>, _impl: T) =>
			() => {},
		use:
			<T>(_token: ServiceToken<T>) =>
			() => {},
		pulsar: {
			on: () => () => {},
			onAny: () => () => {},
			emit: (event, data) => events.push({ event, data }),
			send: async () => ({ message: {}, receipts: [] }),
			reply: async () => ({ message: {}, receipts: [] }),
			postRoom: async () => ({}),
			agents: {
				list: () => [],
				get: () => undefined,
				stop: async () => ({ result: "not-running" }),
				spawn: async () => ({}),
			},
		},
		storage: {
			dir: async () => "/tmp/pulsar-ports-test",
			readJson: async (key, fallback) => {
				const raw = store.get(key);
				return raw === undefined ? fallback : JSON.parse(raw);
			},
			writeJson: async (key, value) => {
				store.set(key, JSON.stringify(value));
			},
			readText: async (key) => store.get(key) ?? null,
			writeText: async (key, value) => {
				store.set(key, value);
			},
			delete: async (key) => store.delete(key),
		},
		jobs: { every: () => () => {} },
		keepAlive: () => () => {},
		http: {
			route: () => () => {},
			get: () => () => {},
			post: () => () => {},
			put: () => () => {},
			delete: () => () => {},
			fetch: () => () => {},
			ui: () => () => {},
			emit: (event, data) => events.push({ event, data }),
		},
		rpc: { handle: () => () => {} },
	};
}

const servers: http.Server[] = [];
afterEach(async () => {
	for (const s of servers.splice(0)) {
		await new Promise<void>((resolve) => s.close(() => resolve()));
	}
});

async function startLocalServer(
	handler: http.RequestListener,
	host = "127.0.0.1",
): Promise<{ server: http.Server; port: number }> {
	const server = http.createServer(handler);
	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(0, host, () => resolve());
	});
	servers.push(server);
	const addr = server.address() as AddressInfo;
	return { server, port: addr.port };
}

function mountPortsPlugin(config: Record<string, unknown> = {}) {
	const tools = new Map<string, McpToolContribution>();
	const rpcs = new Map<string, RpcContribution>();
	const commands: PluginCommand[] = [];
	let httpRoute: HttpRouteContribution | null = null;
	const events: Array<{ event: string; data: unknown }> = [];

	const ctx = makePluginCtx("ports", config, events);
	ctx.contribute = (point, value) => {
		if (point.id === MCP_TOOL.id) {
			const t = value as McpToolContribution;
			tools.set(t.name, t);
		} else if (point.id === RPC.id) {
			const r = value as RpcContribution;
			rpcs.set(r.method, r);
		} else if (point.id === CLI_COMMAND.id) {
			commands.push(value as PluginCommand);
		} else if (point.id === HTTP_ROUTE.id) {
			httpRoute = value as HttpRouteContribution;
		}
		return () => {};
	};

	const cleanup = portsPlugin.daemon!(ctx);
	return {
		tools,
		rpcs,
		commands,
		getHttp: () => httpRoute!,
		events,
		cleanup: async () => {
			if (typeof cleanup === "function") await cleanup();
		},
	};
}

describe("ports plugin conformance & SSRF guards", () => {
	test("passes runPluginConformance cleanly and stays dormant on start", async () => {
		const res = await runPluginConformance(portsPlugin);
		expect(res.ok).toBe(true);
		expect(res.issues).toEqual([]);
		expect(res.checksPassed).toBeGreaterThanOrEqual(4);
	});

	test("rejects non-loopback hosts, DNS tricks, IPv6 zones, userinfo, and bad ports", () => {
		expect(parseLoopbackHost(undefined)).toBe("127.0.0.1");
		expect(parseLoopbackHost("127.0.0.1")).toBe("127.0.0.1");
		expect(parseLoopbackHost("::1")).toBe("::1");
		expect(parseLoopbackHost("[::1]")).toBe("::1");

		for (const bad of [
			"example.com",
			"169.254.169.254",
			"localhost.evil.com",
			"localhost",
			"0.0.0.0",
			"127.0.0.2",
			"10.0.0.1",
			"::1%lo0",
			"[::1%25eth0]",
			"::ffff:127.0.0.1",
			"admin:secret@127.0.0.1",
			"127.0.0.1@evil.com",
			"http://127.0.0.1",
		]) {
			expect(() => parseLoopbackHost(bad)).toThrow(PortValidationError);
		}

		expect(parseTargetPort(3000)).toBe(3000);
		expect(parseTargetPort("65535")).toBe(65535);
		expect(parseTargetPort(80, { allowPrivilegedPorts: true })).toBe(80);
		for (const badPort of [0, -1, 80, 443, 1023, 65536, 99999, 3.5, "abc"]) {
			expect(() => parseTargetPort(badPort)).toThrow(PortValidationError);
		}

		expect(
			assertLoopbackTargetUrl("http://127.0.0.1:5173/app", "127.0.0.1", 5173)
				.pathname,
		).toBe("/app");
		for (const badUrl of [
			"http://169.254.169.254:5173/latest/meta-data",
			"http://localhost.evil.com:5173/",
			"http://user:pass@127.0.0.1:5173/",
			"https://127.0.0.1:5173/",
			"http://127.0.0.1:9999/",
			"http://[::1%25eth0]:5173/",
			"http://127.0.0.1:5173/\\evil",
		]) {
			expect(() => assertLoopbackTargetUrl(badUrl, "127.0.0.1", 5173)).toThrow(
				PortValidationError,
			);
		}
	});

	test("strips hop-by-hop and Pulsar auth/session headers", () => {
		const src = new Headers({
			Authorization: "Bearer super-secret-operator-token",
			Cookie: "pulsar_session=abc123",
			"X-Pulsar": "1",
			"X-Pulsar-Token": "tok",
			"X-Forwarded-For": "10.0.0.5",
			Connection: "keep-alive, x-custom-hop",
			"X-Custom-Hop": "drop-me",
			Host: "pulsar.tailnet.ts.net",
			Accept: "application/json",
			"X-App-Header": "keep-me",
		});
		const clean = stripUpstreamRequestHeaders(src);
		expect(clean.get("authorization")).toBeNull();
		expect(clean.get("cookie")).toBeNull();
		expect(clean.get("x-pulsar")).toBeNull();
		expect(clean.get("x-pulsar-token")).toBeNull();
		expect(clean.get("x-forwarded-for")).toBeNull();
		expect(clean.get("connection")).toBeNull();
		expect(clean.get("x-custom-hop")).toBeNull();
		expect(clean.get("host")).toBeNull();
		expect(clean.get("accept")).toBe("application/json");
		expect(clean.get("x-app-header")).toBe("keep-me");
	});
});

describe("ports plugin reverse proxy, RBAC, MCP, and CLI", () => {
	test("proxies to real local node:http server, strips operator headers, and blocks external redirects", async () => {
		let seenHeaders: http.IncomingHttpHeaders = {};
		let seenPath = "";
		let seenBody = "";
		const { port } = await startLocalServer((req, res) => {
			seenHeaders = req.headers;
			seenPath = req.url ?? "";
			if (req.url === "/evil-redirect") {
				res.writeHead(302, { Location: "http://169.254.169.254/latest/" });
				res.end();
				return;
			}
			if (req.url === "/local-redirect") {
				res.writeHead(302, { Location: "/after?ok=1" });
				res.end();
				return;
			}
			if (req.method === "POST") {
				const chunks: Buffer[] = [];
				req.on("data", (c) => chunks.push(Buffer.from(c)));
				req.on("end", () => {
					seenBody = Buffer.concat(chunks).toString("utf8");
					res.writeHead(200, { "Content-Type": "application/json" });
					res.end(JSON.stringify({ echoed: seenBody }));
				});
				return;
			}
			res.writeHead(200, { "Content-Type": "application/json" });
			res.end(JSON.stringify({ path: req.url, ok: true }));
		});

		const mounted = mountPortsPlugin({ ownerLogin: "owner@example.com" });
		try {
			const httpRoute = mounted.getHttp();
			expect(httpRoute.allowTeam).toBe(true);

			const ownerPrincipal: PluginPrincipal = {
				kind: "human",
				login: "owner@example.com",
				node: "mac",
				verified: true,
			};
			const unverifiedOwner: PluginPrincipal = {
				kind: "human",
				login: "owner@example.com",
				node: "mac",
				verified: false,
			};
			const teammate: PluginPrincipal = {
				kind: "human",
				login: '["tailscale","example.ts.net","u2"]',
				node: "peer",
				verified: true,
			};

			// Opening a team forward requires verified operator.
			const deniedTeamOpen = await httpRoute.fetch(
				new Request("http://local/forwards", {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({ port, visibility: "team" }),
				}),
				{
					pluginId: "ports" as PluginId,
					principal: unverifiedOwner,
					session: null,
					path: "/forwards",
					params: {},
				},
			);
			expect(deniedTeamOpen.status).toBe(403);

			// Teammate cannot open a forward.
			const teammateOpen = await httpRoute.fetch(
				new Request("http://local/forwards", {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({ port }),
				}),
				{
					pluginId: "ports" as PluginId,
					principal: teammate,
					session: null,
					path: "/forwards",
					params: {},
				},
			);
			expect(teammateOpen.status).toBe(403);

			// Owner opens a private ("owner") forward.
			const openRes = await httpRoute.fetch(
				new Request("http://local/forwards", {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({ port, label: "vite", visibility: "owner" }),
				}),
				{
					pluginId: "ports" as PluginId,
					principal: ownerPrincipal,
					session: null,
					path: "/forwards",
					params: {},
				},
			);
			expect(openRes.status).toBe(201);
			const { forward: privateFwd } = (await openRes.json()) as {
				forward: { id: string; proxyPath: string };
			};

			// Proxy GET strips Authorization / Cookie / X-Pulsar.
			const proxyRes = await httpRoute.fetch(
				new Request(`http://local/proxy/${privateFwd.id}/hello?x=1`, {
					headers: {
						Authorization: "Bearer operator-secret",
						Cookie: "sid=secret",
						"X-Pulsar": "1",
						"X-Pulsar-Internal": "yes",
						"X-Custom": "pass",
					},
				}),
				{
					pluginId: "ports" as PluginId,
					principal: ownerPrincipal,
					session: null,
					path: `/proxy/${privateFwd.id}/hello`,
					params: {},
				},
			);
			expect(proxyRes.status).toBe(200);
			expect(await proxyRes.json()).toEqual({ path: "/hello?x=1", ok: true });
			expect(seenPath).toBe("/hello?x=1");
			expect(seenHeaders.authorization).toBeUndefined();
			expect(seenHeaders.cookie).toBeUndefined();
			expect(seenHeaders["x-pulsar"]).toBeUndefined();
			expect(seenHeaders["x-pulsar-internal"]).toBeUndefined();
			expect(seenHeaders["x-custom"]).toBe("pass");

			// Proxy POST forwards body cleanly.
			const postRes = await httpRoute.fetch(
				new Request(`http://local/proxy/${privateFwd.id}/submit`, {
					method: "POST",
					headers: { "Content-Type": "text/plain" },
					body: "payload-123",
				}),
				{
					pluginId: "ports" as PluginId,
					principal: ownerPrincipal,
					session: null,
					path: `/proxy/${privateFwd.id}/submit`,
					params: {},
				},
			);
			expect(postRes.status).toBe(200);
			expect(seenBody).toBe("payload-123");

			// External redirect is blocked (502), local redirect is rewritten.
			const evilRedir = await httpRoute.fetch(
				new Request(`http://local/proxy/${privateFwd.id}/evil-redirect`),
				{
					pluginId: "ports" as PluginId,
					principal: ownerPrincipal,
					session: null,
					path: `/proxy/${privateFwd.id}/evil-redirect`,
					params: {},
				},
			);
			expect(evilRedir.status).toBe(502);
			expect(
				((await evilRedir.json()) as { error: { code: string } }).error.code,
			).toBe("redirect_blocked");

			const localRedir = await httpRoute.fetch(
				new Request(`http://local/proxy/${privateFwd.id}/local-redirect`),
				{
					pluginId: "ports" as PluginId,
					principal: ownerPrincipal,
					session: null,
					path: `/proxy/${privateFwd.id}/local-redirect`,
					params: {},
				},
			);
			expect(localRedir.status).toBe(302);
			expect(localRedir.headers.get("location")).toBe(
				`/api/plugins/ports/proxy/${privateFwd.id}/after?ok=1`,
			);

			// Teammate is blocked from private forward (403) and sees empty list.
			const teammateProxy = await httpRoute.fetch(
				new Request(`http://local/proxy/${privateFwd.id}/hello`),
				{
					pluginId: "ports" as PluginId,
					principal: teammate,
					session: null,
					path: `/proxy/${privateFwd.id}/hello`,
					params: {},
				},
			);
			expect(teammateProxy.status).toBe(403);

			const teammateList = await httpRoute.fetch(
				new Request("http://local/forwards"),
				{
					pluginId: "ports" as PluginId,
					principal: teammate,
					session: null,
					path: "/forwards",
					params: {},
				},
			);
			expect(
				((await teammateList.json()) as { forwards: unknown[] }).forwards,
			).toEqual([]);

			// Unverified owner cannot promote forward to team.
			const badPatch = await httpRoute.fetch(
				new Request(`http://local/forwards/${privateFwd.id}`, {
					method: "PATCH",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({ visibility: "team" }),
				}),
				{
					pluginId: "ports" as PluginId,
					principal: unverifiedOwner,
					session: null,
					path: `/forwards/${privateFwd.id}`,
					params: {},
				},
			);
			expect(badPatch.status).toBe(403);

			// Verified owner promotes forward to team -> teammate can list and proxy, NOT delete.
			const okPatch = await httpRoute.fetch(
				new Request(`http://local/forwards/${privateFwd.id}`, {
					method: "PATCH",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({ visibility: "team" }),
				}),
				{
					pluginId: "ports" as PluginId,
					principal: ownerPrincipal,
					session: null,
					path: `/forwards/${privateFwd.id}`,
					params: {},
				},
			);
			expect(okPatch.status).toBe(200);

			const teamOk = await httpRoute.fetch(
				new Request(`http://local/proxy/${privateFwd.id}/shared`),
				{
					pluginId: "ports" as PluginId,
					principal: teammate,
					session: null,
					path: `/proxy/${privateFwd.id}/shared`,
					params: {},
				},
			);
			expect(teamOk.status).toBe(200);
			expect(await teamOk.json()).toEqual({ path: "/shared", ok: true });

			const teamDel = await httpRoute.fetch(
				new Request(`http://local/forwards/${privateFwd.id}`, {
					method: "DELETE",
				}),
				{
					pluginId: "ports" as PluginId,
					principal: teammate,
					session: null,
					path: `/forwards/${privateFwd.id}`,
					params: {},
				},
			);
			expect(teamDel.status).toBe(403);

			// Owner closes forward cleanly.
			const delRes = await httpRoute.fetch(
				new Request(`http://local/forwards/${privateFwd.id}`, {
					method: "DELETE",
				}),
				{
					pluginId: "ports" as PluginId,
					principal: ownerPrincipal,
					session: null,
					path: `/forwards/${privateFwd.id}`,
					params: {},
				},
			);
			expect(delRes.status).toBe(200);
			expect(
				(
					await httpRoute.fetch(
						new Request(`http://local/proxy/${privateFwd.id}/`),
						{
							pluginId: "ports" as PluginId,
							principal: ownerPrincipal,
							session: null,
							path: `/proxy/${privateFwd.id}/`,
							params: {},
						},
					)
				).status,
			).toBe(404);
		} finally {
			await mounted.cleanup();
		}
	});

	test("exposes raw MCP tools (port_open, port_list, port_close) and CLI command (port)", async () => {
		const mounted = mountPortsPlugin();
		try {
			const openTool = mounted.tools.get("port_open")!;
			const listTool = mounted.tools.get("port_list")!;
			const closeTool = mounted.tools.get("port_close")!;
			expect(openTool.rawName).toBe(true);
			expect(listTool.rawName).toBe(true);
			expect(closeTool.rawName).toBe(true);

			const ac = new AbortController();
			const agentCtx = {
				principal: { kind: "agent" as const, agentId: "claude:1" },
				signal: ac.signal,
			};
			const terminalCtx = {
				principal: { kind: "terminal" as const },
				signal: ac.signal,
			};

			// Agent cannot open team forward.
			expect(() =>
				openTool.handler({ port: 5173, visibility: "team" }, agentCtx),
			).toThrow(PortValidationError);

			// Agent can open owner forward.
			const opened = (await openTool.handler(
				{ port: 5173, label: "dev" },
				agentCtx,
			)) as { forward: { id: string; host: string; port: number } };
			expect(opened.forward.host).toBe("127.0.0.1");
			expect(opened.forward.port).toBe(5173);

			const listed = (await listTool.handler({}, agentCtx)) as {
				forwards: Array<{ id: string }>;
			};
			expect(listed.forwards.map((f) => f.id)).toEqual([opened.forward.id]);

			await closeTool.handler({ id: opened.forward.id }, agentCtx);
			expect(mounted.events.map((e) => e.event)).toEqual(["opened", "closed"]);
			expect(
				((await listTool.handler({}, terminalCtx)) as { forwards: unknown[] })
					.forwards,
			).toEqual([]);

			// CLI command dispatches to ports.open / ports.list / ports.close RPCs.
			const cmd = mounted.commands.find((c) => c.name === "port")!;
			expect(cmd?.name).toBe("port");
			const calls: Array<{ method: string; params?: Record<string, unknown> }> =
				[];
			const cliCtx = {
				pluginId: "ports" as PluginId,
				config: {},
				call: async <T>(method: string, params?: Record<string, unknown>) => {
					calls.push({ method, params });
					const rpc = mounted.rpcs.get(method)!;
					return (await rpc.handler(params ?? {}, terminalCtx)) as T;
				},
				pluginUrl: async () => null,
				openUrl: async () => false,
			};
			expect(
				await cmd.run(["open", "4321", "--label", "astro", "--team"], cliCtx),
			).toBe(0);
			expect(calls[0]).toEqual({
				method: "ports.open",
				params: { port: 4321, label: "astro", visibility: "team" },
			});
			expect(await cmd.run(["ls"], cliCtx)).toBe(0);
			const regList = (await mounted.rpcs
				.get("ports.list")!
				.handler({}, terminalCtx)) as { forwards: Array<{ id: string }> };
			expect(regList.forwards.length).toBe(1);
			expect(await cmd.run(["close", regList.forwards[0]!.id], cliCtx)).toBe(0);
			expect(
				(
					(await mounted.rpcs.get("ports.list")!.handler({}, terminalCtx)) as {
						forwards: unknown[];
					}
				).forwards,
			).toEqual([]);
		} finally {
			await mounted.cleanup();
		}
	});

	test("a forward to port 80 is allowed when privileged ports are", () => {
		expect(
			assertLoopbackTargetUrl("http://127.0.0.1:80/a", "127.0.0.1", 80)
				.pathname,
		).toBe("/a");
		expect(() =>
			assertLoopbackTargetUrl("http://127.0.0.1/", "127.0.0.1", 3000),
		).toThrow("does not match");
	});

	test("turning the plugin off ends a response that still streams", async () => {
		let closed = false;
		const server = await startLocalServer((_req, res) => {
			res.writeHead(200, { "Content-Type": "text/event-stream" });
			res.write("data: 1\n\n");
			res.on("close", () => {
				closed = true;
			});
		});
		const reg = new PortForwardRegistry();
		const terminal = { kind: "terminal" as const };
		const fwd = reg.open({ port: server.port }, terminal);
		const res = await reg.proxy(
			new Request("http://localhost/"),
			fwd.id,
			"/",
			"",
			terminal,
		);
		const reader = res.body!.getReader();
		expect((await reader.read()).done).toBe(false);
		reg.clear();
		await reader.read().catch(() => {});
		await until(() => closed);
	});

	test("PortForwardRegistry enforces explicit IPv6 loopback handling", () => {
		const reg = new PortForwardRegistry();
		const fwd = reg.open({ port: 8080, host: "::1" }, { kind: "terminal" });
		expect(fwd.host).toBe("::1");
		expect(fwd.proxyPath).toBe(`/api/plugins/ports/proxy/${fwd.id}/`);
	});
});
