import type { InputSchema, Tool } from "../mcp-server.ts";
import { schema as $ } from "../mcp-server.ts";
import { isBuiltinPluginId } from "../plugins/config.ts";
import type { McpToolCtx, PulsarToolSession } from "./shared.ts";
import { text, toHuman } from "./shared.ts";

export interface PluginMcpToolInfo {
	pluginId: string;
	name: string;
	title: string;
	description: string;
	inputSchema: Readonly<Record<string, unknown>>;
	access: "agent" | "operator" | "any";
	readOnly?: boolean;
}

export function formatPluginMcpToolName(
	pluginId: string,
	rawToolName: string,
	rawName?: boolean,
): string {
	if (rawName && isBuiltinPluginId(pluginId)) return rawToolName;
	return `plugin_${pluginId.replace(/-/g, "_")}_${rawToolName.replace(/-/g, "_")}`;
}

export function pluginMcpToolsEnabled(
	env: NodeJS.ProcessEnv = process.env,
	explicit?: boolean,
): boolean {
	if (typeof explicit === "boolean") return explicit;
	return /^(1|true|yes|on)$/i.test(env.PULSAR_PLUGIN_MCP_TOOLS?.trim() ?? "");
}

function assertOperatorCaller(s: PulsarToolSession, toolName: string): void {
	const me = s.me;
	if (!me) return;
	if (me.id === "cli:operator" || toHuman(me.id)) return;
	throw new Error(
		`${toolName} requires an operator caller; agents cannot manage daemon plugins`,
	);
}

/**
 * Register opt-in operator-gated plugin management MCP tools:
 * `plugin_list`, `plugin_docs`, and `plugin_reload`.
 * Disabled by default unless `PULSAR_PLUGIN_MCP_TOOLS=1` (or `enabled: true`).
 */
export function registerPluginManagementTools(
	ctx: McpToolCtx,
	opts: { enabled?: boolean; env?: NodeJS.ProcessEnv } = {},
): boolean {
	if (!pluginMcpToolsEnabled(opts.env ?? process.env, opts.enabled)) {
		return false;
	}

	ctx.tool(
		"plugin_list",
		{
			title: "List Pulsar plugins",
			description:
				"Operator-only: list installed and built-in Pulsar plugins with their status and source.",
			input: $.object({}),
			readOnly: true,
		},
		async (s) => {
			assertOperatorCaller(s, "plugin_list");
			const r = await s.call<{ plugins: unknown[] }>("plugins.list", {});
			return text(JSON.stringify(r, null, 2));
		},
	);

	ctx.tool(
		"plugin_docs",
		{
			title: "Read Pulsar plugin docs",
			description:
				"Operator-only: show metadata, status, and contributed MCP tools for one plugin or all plugins.",
			input: $.object({
				id: $.str({ description: "Optional plugin id to inspect." }),
			}),
			readOnly: true,
		},
		async (s, args: { id?: string }) => {
			assertOperatorCaller(s, "plugin_docs");
			const listRes = await s.call<{
				plugins: Array<{
					id: string;
					name: string;
					version?: string;
					description?: string;
					source: string;
					enabled: boolean;
					status: { state: string; error?: string };
				}>;
			}>("plugins.list", {});
			let mcpToolsError: string | undefined;
			const toolsRes = await s
				.call<{ tools: PluginMcpToolInfo[] }>("plugins.mcp_tools", {})
				.catch((err: unknown) => {
					mcpToolsError = err instanceof Error ? err.message : String(err);
					return { tools: [] as PluginMcpToolInfo[] };
				});
			const target = args.id?.trim();
			const plugins = target
				? listRes.plugins.filter((p) => p.id === target)
				: listRes.plugins;
			if (target && plugins.length === 0) {
				throw new Error(`plugin "${target}" not found`);
			}
			const docs = plugins.map((p) => ({
				...p,
				mcpTools: toolsRes.tools
					.filter((t) => t.pluginId === p.id)
					.map((t) => ({
						name: t.name,
						title: t.title,
						description: t.description,
						access: t.access,
						inputSchema: t.inputSchema,
					})),
			}));
			return text(
				JSON.stringify(
					{
						plugins: docs,
						...(mcpToolsError ? { mcpToolsError } : {}),
					},
					null,
					2,
				),
			);
		},
	);

	ctx.tool(
		"plugin_reload",
		{
			title: "Reload Pulsar plugin",
			description:
				"Operator-only: reload a Pulsar plugin (or all plugins when id is omitted).",
			input: $.object({
				id: $.str({
					description: "Optional plugin id to reload; omit to reload all.",
				}),
			}),
		},
		async (s, args: { id?: string }) => {
			assertOperatorCaller(s, "plugin_reload");
			const id = args.id?.trim();
			const r = await s.call<{ plugins: unknown[] }>(
				"plugins.reload",
				id ? { id } : {},
			);
			return text(JSON.stringify(r, null, 2));
		},
	);

	return true;
}

export interface PluginMcpSyncTarget {
	tool(t: Tool): void;
	deleteTool(name: string): boolean;
	onToolsListChanged?(): void;
}

/**
 * Synchronize dynamic plugin-contributed MCP tools into an `McpCore` /
 * `McpStdioServer`. Emits `onToolsListChanged` when the tool set changes.
 */
export function createPluginMcpToolSyncer(opts: {
	target: PluginMcpSyncTarget;
	sessionFor: (
		meta: Record<string, unknown> | undefined,
		args?: unknown,
		tool?: string,
	) => Promise<PulsarToolSession>;
	active?: () => void;
}) {
	let registeredNames = new Set<string>();
	let lastFingerprint = "";

	const formatResult = (raw: unknown) => {
		if (
			raw &&
			typeof raw === "object" &&
			Array.isArray((raw as { content?: unknown }).content)
		) {
			return raw as {
				content: { type: "text"; text: string }[];
				isError?: boolean;
			};
		}
		if (typeof raw === "string") return text(raw);
		return text(JSON.stringify(raw ?? null, null, 2));
	};

	const sync = async (session: PulsarToolSession): Promise<boolean> => {
		const res = await session.call<{ tools: PluginMcpToolInfo[] }>(
			"plugins.mcp_tools",
			{},
		);
		const tools = Array.isArray(res?.tools) ? res.tools : [];
		const nextFingerprint = JSON.stringify(
			tools
				.map((t) => ({
					name: t.name,
					title: t.title,
					description: t.description,
					inputSchema: t.inputSchema,
					readOnly: t.readOnly,
					access: t.access,
				}))
				.sort((a, b) => a.name.localeCompare(b.name)),
		);
		if (nextFingerprint === lastFingerprint) return false;

		const nextNames = new Set<string>();
		for (const def of tools) {
			nextNames.add(def.name);
			opts.target.tool({
				name: def.name,
				title: def.title,
				description: def.description,
				inputSchema: (def.inputSchema &&
				typeof def.inputSchema === "object" &&
				def.inputSchema.type === "object"
					? def.inputSchema
					: { type: "object", properties: {} }) as unknown as InputSchema,
				...(def.readOnly ? { annotations: { readOnlyHint: true } } : {}),
				handler: async (args: Record<string, unknown>, meta) => {
					opts.active?.();
					let s: PulsarToolSession | undefined;
					try {
						s = await opts.sessionFor(meta, args, def.name);
						const out = await s.call<{ result: unknown }>("plugins.mcp_call", {
							name: def.name,
							args: args ?? {},
						});
						return formatResult(out?.result);
					} catch (e) {
						return {
							content: [
								{
									type: "text" as const,
									text: `pulsar: ${e instanceof Error ? e.message : String(e)}`,
								},
							],
							isError: true,
						};
					} finally {
						s?.closeTool?.();
					}
				},
			});
		}

		for (const oldName of registeredNames) {
			if (!nextNames.has(oldName)) {
				opts.target.deleteTool(oldName);
			}
		}
		registeredNames = nextNames;
		lastFingerprint = nextFingerprint;
		opts.target.onToolsListChanged?.();
		return true;
	};

	return {
		sync,
		names: () => [...registeredNames],
	};
}
