import { fileURLToPath } from "node:url";
import {
	CLI_COMMAND,
	definePlugin,
	HTTP_ROUTE,
	MCP_TOOL,
	RPC,
	WEB_EXTENSION,
} from "../../../plugin-sdk.ts";
import { INTERNAL_SERVICE } from "../../internal.ts";
import { portsCommands } from "./cli.ts";
import {
	PortForwardRegistry,
	type PortsConfig,
	PortValidationError,
} from "./proxy.ts";

export {
	assertLoopbackTargetUrl,
	buildUpstreamUrl,
	canAccessForward,
	canManageForward,
	isOwnerPrincipal,
	isVerifiedOperator,
	type LoopbackHost,
	loopbackOrigin,
	type PortForward,
	PortForwardRegistry,
	type PortsConfig,
	PortValidationError,
	type PortVisibility,
	parseLoopbackHost,
	parseTargetPort,
	parseVisibility,
	stripUpstreamRequestHeaders,
	stripUpstreamResponseHeaders,
} from "./proxy.ts";

async function readJsonBody(req: Request): Promise<Record<string, unknown>> {
	const text = await req.text();
	if (!text.trim()) return {};
	const parsed = JSON.parse(text) as unknown;
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
		throw new PortValidationError(
			"request body must be a JSON object",
			"invalid_body",
			400,
		);
	}
	return parsed as Record<string, unknown>;
}

function errorResponse(err: unknown): Response {
	if (err instanceof PortValidationError) {
		return Response.json(
			{ error: { code: err.code, message: err.message } },
			{ status: err.status },
		);
	}
	if (err instanceof SyntaxError) {
		return Response.json(
			{ error: { code: "invalid_json", message: err.message } },
			{ status: 400 },
		);
	}
	return Response.json(
		{
			error: {
				code: "internal_error",
				message: err instanceof Error ? err.message : String(err),
			},
		},
		{ status: 500 },
	);
}

export const portsPlugin = definePlugin<PortsConfig>({
	id: "ports",
	name: "Port Forwards",
	description: "Forwards local loopback dev server ports over Pulsar HTTP.",
	commands: portsCommands,

	daemon(ctx) {
		// Dormant by default: zero sockets, zero timers, zero upstream listeners.
		const registry = new PortForwardRegistry(ctx.config);
		const configuredOwner =
			typeof ctx.config.ownerLogin === "string" ? ctx.config.ownerLogin : null;
		let serviceRef: { poolMembers: { owner: string | null } } | null = null;
		const getPoolOwner = (): string | null =>
			configuredOwner ?? serviceRef?.poolMembers.owner ?? null;

		const offService = ctx.use(INTERNAL_SERVICE, (svc) => {
			serviceRef = svc;
			return () => {
				if (serviceRef === svc) serviceRef = null;
			};
		});

		const offCli = ctx.contribute(CLI_COMMAND, portsCommands[0]!);

		const offRpcList = ctx.contribute(RPC, {
			method: "ports.list",
			rawMethod: true,
			access: "agent",
			handler: (_params, rctx) => ({
				forwards: registry.list(rctx.principal, getPoolOwner()),
			}),
		});

		const offRpcOpen = ctx.contribute(RPC, {
			method: "ports.open",
			rawMethod: true,
			access: "operator",
			handler: (params, rctx) => {
				const forward = registry.open(params, rctx.principal, getPoolOwner());
				ctx.pulsar.emit("opened", forward);
				return { forward };
			},
		});

		const offRpcClose = ctx.contribute(RPC, {
			method: "ports.close",
			rawMethod: true,
			access: "operator",
			handler: (params, rctx) => {
				const id = typeof params.id === "string" ? params.id : "";
				const closed = registry.close(id, rctx.principal, getPoolOwner());
				ctx.pulsar.emit("closed", { id: closed.id });
				return { closed };
			},
		});

		const offMcpOpen = ctx.contribute(MCP_TOOL, {
			name: "port_open",
			title: "Open Port Forward",
			description:
				"Open a loopback-only HTTP reverse-proxy forward to a local dev server port (127.0.0.1 or ::1).",
			rawName: true,
			access: "agent",
			inputSchema: {
				type: "object",
				properties: {
					port: {
						type: "integer",
						description: "Local TCP port (>= 1024 unless privileged enabled).",
					},
					label: { type: "string", description: "Optional display label." },
					host: {
						type: "string",
						enum: ["127.0.0.1", "::1"],
						description: "Loopback host (default 127.0.0.1).",
					},
					visibility: {
						type: "string",
						enum: ["owner", "team"],
						description:
							"Visibility scope. Setting 'team' requires a verified operator.",
					},
				},
				required: ["port"],
			},
			handler: (args, mctx) => {
				const forward = registry.open(args, mctx.principal, getPoolOwner());
				ctx.pulsar.emit("opened", forward);
				return { forward };
			},
		});

		const offMcpList = ctx.contribute(MCP_TOOL, {
			name: "port_list",
			title: "List Port Forwards",
			description: "List active loopback port forwards accessible to you.",
			rawName: true,
			access: "agent",
			readOnly: true,
			inputSchema: {
				type: "object",
				properties: {},
			},
			handler: (_args, mctx) => ({
				forwards: registry.list(mctx.principal, getPoolOwner()),
			}),
		});

		const offMcpClose = ctx.contribute(MCP_TOOL, {
			name: "port_close",
			title: "Close Port Forward",
			description: "Close an active loopback port forward by id.",
			rawName: true,
			access: "agent",
			inputSchema: {
				type: "object",
				properties: {
					id: { type: "string", description: "Forward id to close." },
				},
				required: ["id"],
			},
			handler: (args, mctx) => {
				const closed = registry.close(
					typeof args.id === "string" ? args.id : "",
					mctx.principal,
					getPoolOwner(),
				);
				ctx.pulsar.emit("closed", { id: closed.id });
				return { closed };
			},
		});

		const offHttp = ctx.contribute(HTTP_ROUTE, {
			// Per-forward visibility enforcement runs inside every handler.
			allowTeam: true,
			fetch: async (req, rctx) => {
				const method = req.method.toUpperCase();
				const path = rctx.path;
				const url = new URL(req.url);

				try {
					if (path === "/forwards" && method === "GET") {
						return Response.json({
							forwards: registry.list(rctx.principal, getPoolOwner()),
						});
					}

					if (path === "/forwards" && method === "POST") {
						const body = await readJsonBody(req);
						const forward = registry.open(body, rctx.principal, getPoolOwner());
						ctx.pulsar.emit("opened", forward);
						return Response.json({ forward }, { status: 201 });
					}

					const fwdMatch = /^\/forwards\/([a-zA-Z0-9_-]+)$/.exec(path);
					if (fwdMatch && method === "DELETE") {
						const closed = registry.close(
							fwdMatch[1]!,
							rctx.principal,
							getPoolOwner(),
						);
						ctx.pulsar.emit("closed", { id: closed.id });
						return Response.json({ closed });
					}
					if (fwdMatch && method === "PATCH") {
						const body = await readJsonBody(req);
						const forward = registry.update(
							fwdMatch[1]!,
							body,
							rctx.principal,
							getPoolOwner(),
						);
						ctx.pulsar.emit("updated", forward);
						return Response.json({ forward });
					}

					const proxyMatch = /^\/proxy\/([a-zA-Z0-9_-]+)(\/.*)?$/.exec(path);
					if (proxyMatch) {
						const id = proxyMatch[1]!;
						const subPath = proxyMatch[2] || "/";
						return await registry.proxy(
							req,
							id,
							subPath,
							url.search,
							rctx.principal,
							getPoolOwner(),
						);
					}

					return Response.json(
						{ error: { code: "not_found", message: `no route ${path}` } },
						{ status: 404 },
					);
				} catch (err) {
					return errorResponse(err);
				}
			},
		});

		const offWebExt = ctx.contribute(WEB_EXTENSION, {
			assetsDir: fileURLToPath(new URL("./web", import.meta.url)),
			scripts: [{ entry: "extension.js" }],
		});

		return () => {
			registry.clear();
			offWebExt();
			offHttp();
			offMcpClose();
			offMcpList();
			offMcpOpen();
			offRpcClose();
			offRpcOpen();
			offRpcList();
			offCli();
			offService();
		};
	},
});
