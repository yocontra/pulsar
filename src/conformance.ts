/**
 * Plugin conformance harness (`import { runPluginConformance } from "pulsar/conformance"`).
 *
 * Intentionally free of devDependencies types and DOM globals so external npm
 * plugins can run conformance checks in their own test suites cleanly.
 */

import {
	type BeforeSendContext,
	type BeforeSendHook,
	type ExtensionPoint,
	HTTP_ROUTE,
	type HttpRouteContribution,
	MCP_TOOL,
	type McpToolContribution,
	MESSAGE_HOOK,
	type PluginContext,
	type PluginId,
	POOL,
	type PulsarPlugin,
	parsePluginId,
	RPC,
	type RpcContribution,
	type ServiceToken,
} from "./plugin-sdk.ts";

export type ConformanceSeverity = "error" | "warn";

export interface ConformanceIssue {
	readonly check: string;
	readonly severity: ConformanceSeverity;
	readonly message: string;
}

export interface ConformanceResult {
	readonly ok: boolean;
	readonly pluginId: string;
	readonly checksPassed: number;
	readonly issues: ConformanceIssue[];
}

export interface ConformanceOptions {
	readonly config?: Readonly<Record<string, unknown>>;
	readonly machine?: string;
	readonly machineId?: string;
	readonly sampleBeforeSend?: BeforeSendContext;
	readonly invokeHooks?: boolean;
}

const VALID_PRIORITIES = new Set(["urgent", "normal", "fyi"]);
const VALID_MCP_ACCESS = new Set(["agent", "operator", "any"]);
const VALID_RPC_ACCESS = new Set(["terminal", "operator", "agent", "any"]);
const DEFAULT_SAMPLE_MESSAGE: BeforeSendContext = {
	kind: "send",
	fromId: "agent:conformance-sender",
	fromName: "Conformance Sender",
	to: "agent:conformance-target",
	body: "conformance ping",
	priority: "normal",
	replyTo: null,
	source: "mcp",
	labels: {},
	depth: 1,
};

function isPlainObject(v: unknown): v is Record<string, unknown> {
	return v !== null && typeof v === "object" && !Array.isArray(v);
}

/** Validate plugin metadata and id rules. */
export function validatePluginMetadata(
	plugin: PulsarPlugin,
): ConformanceIssue[] {
	const issues: ConformanceIssue[] = [];
	if (!plugin || typeof plugin !== "object") {
		issues.push({
			check: "metadata",
			severity: "error",
			message: "plugin must be a non-null object",
		});
		return issues;
	}
	if (!parsePluginId(plugin.id)) {
		issues.push({
			check: "id",
			severity: "error",
			message: `invalid or reserved plugin id "${String(plugin.id)}"`,
		});
	}
	if (plugin.name !== undefined && typeof plugin.name !== "string") {
		issues.push({
			check: "metadata",
			severity: "error",
			message: "plugin.name must be a string when provided",
		});
	}
	if (plugin.version !== undefined && typeof plugin.version !== "string") {
		issues.push({
			check: "metadata",
			severity: "error",
			message: "plugin.version must be a string when provided",
		});
	}
	if (
		plugin.description !== undefined &&
		typeof plugin.description !== "string"
	) {
		issues.push({
			check: "metadata",
			severity: "error",
			message: "plugin.description must be a string when provided",
		});
	}
	if (plugin.requires !== undefined) {
		if (!Array.isArray(plugin.requires)) {
			issues.push({
				check: "metadata",
				severity: "error",
				message: "plugin.requires must be an array of plugin ids",
			});
		} else {
			for (const dep of plugin.requires) {
				if (typeof dep !== "string" || !parsePluginId(dep)) {
					issues.push({
						check: "metadata",
						severity: "error",
						message: `invalid dependency id "${String(dep)}" in plugin.requires`,
					});
				}
			}
		}
	}
	if (plugin.commands !== undefined) {
		if (!Array.isArray(plugin.commands)) {
			issues.push({
				check: "commands",
				severity: "error",
				message: "plugin.commands must be an array",
			});
		} else {
			for (const cmd of plugin.commands) {
				if (!cmd || typeof cmd !== "object") {
					issues.push({
						check: "commands",
						severity: "error",
						message: "command entry must be an object",
					});
					continue;
				}
				for (const field of ["name", "synopsis", "summary", "usage"] as const) {
					if (typeof cmd[field] !== "string" || !cmd[field].trim()) {
						issues.push({
							check: "commands",
							severity: "error",
							message: `command "${String(cmd.name)}" is missing string field "${field}"`,
						});
					}
				}
				if (typeof cmd.run !== "function") {
					issues.push({
						check: "commands",
						severity: "error",
						message: `command "${String(cmd.name)}" must define a run() function`,
					});
				}
			}
		}
	}
	if (plugin.daemon !== undefined && typeof plugin.daemon !== "function") {
		issues.push({
			check: "daemon",
			severity: "error",
			message: "plugin.daemon must be a function when provided",
		});
	}
	return issues;
}

/** Validate an `MCP_TOOL` contribution shape. */
export function validateMcpToolContribution(
	value: unknown,
): ConformanceIssue[] {
	const issues: ConformanceIssue[] = [];
	if (!isPlainObject(value)) {
		issues.push({
			check: "mcp_tool",
			severity: "error",
			message: "MCP_TOOL contribution must be an object",
		});
		return issues;
	}
	const tool = value as Partial<McpToolContribution>;
	if (typeof tool.name !== "string" || !tool.name.trim()) {
		issues.push({
			check: "mcp_tool",
			severity: "error",
			message: "MCP_TOOL.name must be a non-empty string",
		});
	}
	if (typeof tool.title !== "string" || !tool.title.trim()) {
		issues.push({
			check: "mcp_tool",
			severity: "error",
			message: `MCP_TOOL "${String(tool.name)}" must have a non-empty title`,
		});
	}
	if (typeof tool.description !== "string" || !tool.description.trim()) {
		issues.push({
			check: "mcp_tool",
			severity: "error",
			message: `MCP_TOOL "${String(tool.name)}" must have a non-empty description`,
		});
	}
	if (!isPlainObject(tool.inputSchema)) {
		issues.push({
			check: "mcp_tool",
			severity: "error",
			message: `MCP_TOOL "${String(tool.name)}" inputSchema must be a plain object`,
		});
	} else {
		if (tool.inputSchema.type !== "object") {
			issues.push({
				check: "mcp_tool",
				severity: "error",
				message: `MCP_TOOL "${String(tool.name)}" inputSchema.type must be "object"`,
			});
		}
		if (
			tool.inputSchema.properties !== undefined &&
			!isPlainObject(tool.inputSchema.properties)
		) {
			issues.push({
				check: "mcp_tool",
				severity: "error",
				message: `MCP_TOOL "${String(tool.name)}" inputSchema.properties must be a plain object`,
			});
		}
		if (
			tool.inputSchema.required !== undefined &&
			(!Array.isArray(tool.inputSchema.required) ||
				tool.inputSchema.required.some((r) => typeof r !== "string"))
		) {
			issues.push({
				check: "mcp_tool",
				severity: "error",
				message: `MCP_TOOL "${String(tool.name)}" inputSchema.required must be a string array`,
			});
		}
	}
	if (tool.access !== undefined && !VALID_MCP_ACCESS.has(tool.access)) {
		issues.push({
			check: "mcp_tool",
			severity: "error",
			message: `MCP_TOOL "${String(tool.name)}" access must be "agent", "operator", or "any"`,
		});
	}
	if (typeof tool.handler !== "function") {
		issues.push({
			check: "mcp_tool",
			severity: "error",
			message: `MCP_TOOL "${String(tool.name)}" must provide a handler function`,
		});
	}
	return issues;
}

/** Validate an `HTTP_ROUTE` contribution shape. */
export function validateHttpRouteContribution(
	value: unknown,
): ConformanceIssue[] {
	const issues: ConformanceIssue[] = [];
	if (!isPlainObject(value)) {
		issues.push({
			check: "http_route",
			severity: "error",
			message: "HTTP_ROUTE contribution must be an object",
		});
		return issues;
	}
	const route = value as Partial<HttpRouteContribution>;
	if (typeof route.fetch !== "function") {
		issues.push({
			check: "http_route",
			severity: "error",
			message: "HTTP_ROUTE must provide a fetch(req, ctx) function",
		});
	}
	if (
		route.prefix !== undefined &&
		(typeof route.prefix !== "string" || !route.prefix.startsWith("/"))
	) {
		issues.push({
			check: "http_route",
			severity: "error",
			message: `HTTP_ROUTE prefix "${String(route.prefix)}" must start with "/"`,
		});
	}
	if (
		route.maxBodyBytes !== undefined &&
		(typeof route.maxBodyBytes !== "number" ||
			!Number.isFinite(route.maxBodyBytes) ||
			route.maxBodyBytes <= 0)
	) {
		issues.push({
			check: "http_route",
			severity: "error",
			message: "HTTP_ROUTE maxBodyBytes must be a positive finite number",
		});
	}
	return issues;
}

/** Validate a `POOL` provider contribution shape. */
export function validatePoolContribution(value: unknown): ConformanceIssue[] {
	const issues: ConformanceIssue[] = [];
	if (value === null) return issues;
	if (!isPlainObject(value)) {
		issues.push({
			check: "pool",
			severity: "error",
			message: "POOL contribution must be an object or null",
		});
		return issues;
	}
	if (typeof value.machineId !== "string") {
		issues.push({
			check: "pool",
			severity: "error",
			message: "POOL.machineId must be a string",
		});
	}
	for (const fn of [
		"agents",
		"get",
		"machines",
		"machine",
		"version",
		"enqueue",
		"ask",
		"sender",
	]) {
		if (typeof value[fn] !== "function") {
			issues.push({
				check: "pool",
				severity: "error",
				message: `POOL must implement ${fn}()`,
			});
		}
	}
	if (!isPlainObject(value.transcripts)) {
		issues.push({
			check: "pool",
			severity: "error",
			message: "POOL.transcripts must be an object",
		});
	} else {
		for (const fn of ["page", "image", "subscribe"]) {
			if (typeof value.transcripts[fn] !== "function") {
				issues.push({
					check: "pool",
					severity: "error",
					message: `POOL.transcripts must implement ${fn}()`,
				});
			}
		}
	}
	if (!isPlainObject(value.approvals)) {
		issues.push({
			check: "pool",
			severity: "error",
			message: "POOL.approvals must be an object",
		});
	} else {
		for (const fn of ["approval", "pendingFor", "options", "decide"]) {
			if (typeof value.approvals[fn] !== "function") {
				issues.push({
					check: "pool",
					severity: "error",
					message: `POOL.approvals must implement ${fn}()`,
				});
			}
		}
	}
	return issues;
}

/** Validate a `MESSAGE_HOOK` contribution and optionally invoke it on a sample message. */
export async function validateBeforeSendHook(
	value: unknown,
	sample: BeforeSendContext = DEFAULT_SAMPLE_MESSAGE,
	invoke = true,
): Promise<ConformanceIssue[]> {
	const issues: ConformanceIssue[] = [];
	if (typeof value !== "function") {
		issues.push({
			check: "message_hook",
			severity: "error",
			message: "MESSAGE_HOOK contribution must be a function",
		});
		return issues;
	}
	if (!invoke) return issues;
	try {
		const decision = await (value as BeforeSendHook)(sample);
		if (!isPlainObject(decision) || typeof decision.action !== "string") {
			issues.push({
				check: "message_hook",
				severity: "error",
				message:
					'MESSAGE_HOOK must return an object with action: "allow" | "modify" | "reject"',
			});
			return issues;
		}
		if (decision.action === "allow") return issues;
		if (decision.action === "modify") {
			if (decision.body !== undefined && typeof decision.body !== "string") {
				issues.push({
					check: "message_hook",
					severity: "error",
					message: 'MESSAGE_HOOK "modify" body must be a string',
				});
			}
			if (
				decision.priority !== undefined &&
				!VALID_PRIORITIES.has(String(decision.priority))
			) {
				issues.push({
					check: "message_hook",
					severity: "error",
					message: `MESSAGE_HOOK "modify" invalid priority "${String(decision.priority)}"`,
				});
			}
			if (decision.labels !== undefined) {
				if (
					!isPlainObject(decision.labels) ||
					Object.values(decision.labels).some((v) => typeof v !== "string")
				) {
					issues.push({
						check: "message_hook",
						severity: "error",
						message:
							'MESSAGE_HOOK "modify" labels must be a plain object mapping strings to strings',
					});
				}
			}
			return issues;
		}
		if (decision.action === "reject") {
			if (typeof decision.reason !== "string") {
				issues.push({
					check: "message_hook",
					severity: "error",
					message: 'MESSAGE_HOOK "reject" must include a string reason',
				});
			}
			if (
				decision.respond !== undefined &&
				typeof decision.respond !== "string"
			) {
				issues.push({
					check: "message_hook",
					severity: "error",
					message: 'MESSAGE_HOOK "reject" respond must be a string when set',
				});
			}
			return issues;
		}
		issues.push({
			check: "message_hook",
			severity: "error",
			message: `MESSAGE_HOOK returned unknown action "${String((decision as { action: unknown }).action)}"`,
		});
	} catch (err) {
		issues.push({
			check: "message_hook",
			severity: "error",
			message: `MESSAGE_HOOK threw on sample message: ${err instanceof Error ? err.message : String(err)}`,
		});
	}
	return issues;
}

function validateRpcContribution(value: unknown): ConformanceIssue[] {
	const issues: ConformanceIssue[] = [];
	if (!isPlainObject(value)) {
		issues.push({
			check: "rpc",
			severity: "error",
			message: "RPC contribution must be an object",
		});
		return issues;
	}
	const rpc = value as Partial<RpcContribution>;
	if (typeof rpc.method !== "string" || !rpc.method.trim()) {
		issues.push({
			check: "rpc",
			severity: "error",
			message: "RPC.method must be a non-empty string",
		});
	}
	if (rpc.access !== undefined && !VALID_RPC_ACCESS.has(rpc.access)) {
		issues.push({
			check: "rpc",
			severity: "error",
			message: `RPC "${String(rpc.method)}" has invalid access "${String(rpc.access)}"`,
		});
	}
	if (typeof rpc.handler !== "function") {
		issues.push({
			check: "rpc",
			severity: "error",
			message: `RPC "${String(rpc.method)}" must provide a handler function`,
		});
	}
	return issues;
}

/**
 * Run the Pulsar plugin conformance suite against a plugin definition.
 * Validates metadata/id, daemon lifecycle and cleanup symmetry, MCP_TOOL
 * schema shape, MESSAGE_HOOK behavior, HTTP_ROUTE handler shape, RPC shape,
 * and POOL provider shape.
 */
export async function runPluginConformance(
	plugin: PulsarPlugin,
	opts: ConformanceOptions = {},
): Promise<ConformanceResult> {
	const issues: ConformanceIssue[] = [];
	let checksPassed = 0;

	const metaIssues = validatePluginMetadata(plugin);
	issues.push(...metaIssues);
	if (!metaIssues.some((i) => i.severity === "error")) checksPassed++;

	const pluginId = (parsePluginId(plugin?.id ?? "") ??
		plugin?.id ??
		"invalid") as PluginId;

	if (!plugin?.daemon) {
		return {
			ok: !issues.some((i) => i.severity === "error"),
			pluginId,
			checksPassed,
			issues,
		};
	}

	const contributions: Array<{ pointId: string; value: unknown }> = [];
	const trackedDisposers: Array<() => void> = [];
	const activeHandles = new Set<string>();
	let handleSeq = 0;
	const storageMap = new Map<string, string>();
	const track = (kind: string) => {
		const key = `${kind}:${++handleSeq}`;
		activeHandles.add(key);
		const dispose = () => {
			activeHandles.delete(key);
		};
		trackedDisposers.push(dispose);
		return () => {
			const idx = trackedDisposers.indexOf(dispose);
			if (idx >= 0) trackedDisposers.splice(idx, 1);
			dispose();
		};
	};

	const addContrib = <T>(point: ExtensionPoint<T>, value: T) => {
		contributions.push({ pointId: point.id, value });
		return track(`contribute:${point.id}`);
	};

	const ctx: PluginContext = {
		id: pluginId,
		config: Object.freeze({ ...(opts.config ?? {}) }),
		machine: opts.machine ?? "conformance-machine",
		machineId: opts.machineId ?? "m_conformance",
		version: "0.0.0-conformance",
		log: () => {},
		contribute: addContrib,
		observe: (point, fn) => {
			try {
				const cleanup = fn([]);
				if (typeof cleanup === "function") trackedDisposers.push(cleanup);
			} catch {}
			return track(`observe:${point.id}`);
		},
		service: <T>(token: ServiceToken<T>, _impl: T) =>
			track(`service:${token.id}`),
		use: <T>(token: ServiceToken<T>) => track(`use:${token.id}`),
		pulsar: {
			on: (event) => track(`event:${event}`),
			onAny: () => track("event:*"),
			emit: () => {},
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
			dir: async () => "/tmp/pulsar-conformance",
			readJson: async (key, fallback) => {
				const raw = storageMap.get(key);
				return raw === undefined ? fallback : JSON.parse(raw);
			},
			writeJson: async (key, value) => {
				storageMap.set(key, JSON.stringify(value));
			},
			readText: async (key) => storageMap.get(key) ?? null,
			writeText: async (key, value) => {
				storageMap.set(key, value);
			},
			delete: async (key) => storageMap.delete(key),
		},
		jobs: {
			every: (name) => track(`job:${name}`),
		},
		keepAlive: (reason) => track(`keepAlive:${reason}`),
		http: {
			route: () => track("http:route"),
			get: () => track("http:get"),
			post: () => track("http:post"),
			put: () => track("http:put"),
			delete: () => track("http:delete"),
			fetch: (handler, hopts) =>
				addContrib(HTTP_ROUTE, {
					fetch: handler,
					...(hopts?.allowTeam !== undefined
						? { allowTeam: hopts.allowTeam }
						: {}),
					...(hopts?.maxBodyBytes !== undefined
						? { maxBodyBytes: hopts.maxBodyBytes }
						: {}),
				}),
			ui: (uiOpts) =>
				addContrib({ id: "pulsar.http.ui" } as ExtensionPoint<unknown>, uiOpts),
			emit: () => {},
		},
		rpc: {
			handle: (method, handler, ropts) =>
				addContrib(RPC, {
					method,
					handler,
					...(ropts?.access ? { access: ropts.access } : {}),
				}),
		},
	};

	let daemonCleanup: unknown;
	let daemonStarted = false;
	try {
		daemonCleanup = await plugin.daemon(ctx);
		daemonStarted = true;
		checksPassed++;
	} catch (err) {
		issues.push({
			check: "daemon",
			severity: "error",
			message: `plugin.daemon() threw: ${err instanceof Error ? err.message : String(err)}`,
		});
	}

	if (daemonStarted) {
		if (daemonCleanup !== undefined && typeof daemonCleanup !== "function") {
			issues.push({
				check: "cleanup",
				severity: "error",
				message: "plugin.daemon() must return void or a cleanup function",
			});
		}

		// Validate all collected contributions.
		for (const c of contributions) {
			if (c.pointId === MCP_TOOL.id) {
				const sub = validateMcpToolContribution(c.value);
				issues.push(...sub);
				if (!sub.some((i) => i.severity === "error")) checksPassed++;
			} else if (c.pointId === HTTP_ROUTE.id) {
				const sub = validateHttpRouteContribution(c.value);
				issues.push(...sub);
				if (!sub.some((i) => i.severity === "error")) checksPassed++;
			} else if (c.pointId === POOL.id) {
				const sub = validatePoolContribution(c.value);
				issues.push(...sub);
				if (!sub.some((i) => i.severity === "error")) checksPassed++;
			} else if (c.pointId === MESSAGE_HOOK.id) {
				const sub = await validateBeforeSendHook(
					c.value,
					opts.sampleBeforeSend,
					opts.invokeHooks !== false,
				);
				issues.push(...sub);
				if (!sub.some((i) => i.severity === "error")) checksPassed++;
			} else if (c.pointId === RPC.id) {
				const sub = validateRpcContribution(c.value);
				issues.push(...sub);
				if (!sub.some((i) => i.severity === "error")) checksPassed++;
			}
		}

		// Verify cleanup symmetry.
		let cleanupOk = true;
		if (typeof daemonCleanup === "function") {
			try {
				await daemonCleanup();
			} catch (err) {
				cleanupOk = false;
				issues.push({
					check: "cleanup",
					severity: "error",
					message: `plugin cleanup threw: ${err instanceof Error ? err.message : String(err)}`,
				});
			}
		}
		for (const d of trackedDisposers.splice(0).reverse()) {
			try {
				d();
			} catch (err) {
				cleanupOk = false;
				issues.push({
					check: "cleanup",
					severity: "error",
					message: `tracked disposer threw: ${err instanceof Error ? err.message : String(err)}`,
				});
			}
		}
		if (activeHandles.size > 0) {
			cleanupOk = false;
			issues.push({
				check: "cleanup",
				severity: "error",
				message: `unreleased plugin handles after cleanup: ${[...activeHandles].join(", ")}`,
			});
		}
		if (cleanupOk) checksPassed++;
	}

	return {
		ok: !issues.some((i) => i.severity === "error"),
		pluginId,
		checksPassed,
		issues,
	};
}
