/**
 * Public plugin SDK for Pulsar (`import { definePlugin } from "pulsar/plugin"`).
 *
 * Intentionally free of devDependencies types (hono, zod, mcp) and DOM globals
 * so external npm plugins compile cleanly with `npm install pulsar`.
 */

export type PluginId = string & { readonly __brand: "PluginId" };

const PLUGIN_ID_RE = /^[a-z][a-z0-9-]{0,63}$/;
const RESERVED_PLUGIN_IDS = new Set([
	"v1",
	"core",
	"system",
	"plugins",
	"__proto__",
	"constructor",
	"prototype",
]);

/** Parse and validate a plugin id. Returns undefined when invalid or reserved. */
export function parsePluginId(raw: string): PluginId | undefined {
	if (typeof raw !== "string") return undefined;
	if (!PLUGIN_ID_RE.test(raw)) return undefined;
	if (RESERVED_PLUGIN_IDS.has(raw)) return undefined;
	return raw as PluginId;
}

/** A typed extension point contributed to by plugins and observed reactively. */
export interface ExtensionPoint<T> {
	readonly id: string;
	readonly __type?: (value: T) => void;
}

/** Define a typed extension point token. */
export function defineExtensionPoint<T>(id: string): ExtensionPoint<T> {
	return { id };
}

/** A typed singleton service token provided by one plugin and consumed via `use()`. */
export interface ServiceToken<T> {
	readonly id: string;
	readonly __type?: (value: T) => void;
}

/** Define a typed singleton service token. */
export function defineService<T>(id: string): ServiceToken<T> {
	return { id };
}

export type PluginPriority = "urgent" | "normal" | "fyi";

export type PluginPrincipal =
	| { kind: "agent"; agentId: string }
	| { kind: "terminal" }
	| {
			kind: "human";
			login: string;
			node: string;
			nodeId?: string;
			name?: string;
			os?: string;
			verified?: boolean;
	  }
	| { kind: "peer"; machineId: string };

export type PluginRpcAccess = "terminal" | "operator" | "agent" | "any";

export interface PluginRpcCallContext {
	readonly principal: PluginPrincipal;
	readonly signal: AbortSignal;
}

export interface RpcContribution {
	/** Method name. Third-party plugins are namespaced as `plugin.<id>.<method>`. */
	readonly method: string;
	/** Default: `"operator"` (terminal or verified human). */
	readonly access?: PluginRpcAccess;
	/** Privileged built-in plugins may register an unprefixed legacy method name. */
	readonly rawMethod?: boolean;
	readonly handler: (
		params: Record<string, unknown>,
		ctx: PluginRpcCallContext,
	) => unknown | Promise<unknown>;
}

export interface PluginHttpRequestContext {
	readonly pluginId: PluginId;
	readonly principal: PluginPrincipal;
	readonly session: { id: string; expiresAt: number } | null;
	/** Path relative to the mounted route prefix (always starts with `/`). */
	readonly path: string;
	readonly params: Record<string, string>;
}

export type PluginHttpHandler = (
	req: Request,
	ctx: PluginHttpRequestContext,
) => Response | Promise<Response>;

export interface HttpRouteContribution {
	/** Optional top-level protocol prefix (privileged built-in only, e.g. `"/fed"`). */
	readonly prefix?: string;
	/** Allow non-owner tailnet teammates (`sharedOperator`). Default: false (owner only). */
	readonly allowTeam?: boolean;
	/** Override the default 2 MB JSON request body limit for this plugin's API. */
	readonly maxBodyBytes?: number;
	readonly fetch: PluginHttpHandler;
}

export interface PluginCspPolicy {
	/** Allowed additive tokens (only `'self'` and `'wasm-unsafe-eval'`). */
	readonly scriptSrc?: readonly string[];
	readonly workerSrc?: readonly string[];
	readonly connectSrc?: readonly string[];
	readonly imgSrc?: readonly string[];
	readonly styleSrc?: readonly string[];
	readonly fontSrc?: readonly string[];
	readonly mediaSrc?: readonly string[];
	readonly frameSrc?: readonly string[];
	/** Allow `'self'` when injecting `<base href>`. */
	readonly baseUri?: "'self'" | "'none'";
}

export interface HttpUiContribution {
	/** Directory containing built static files (with `index.html`). */
	readonly dir: string;
	/** Optional directories of older retained builds for immutable asset fallback. */
	readonly olderDirs?: () => Promise<string[]>;
	/** Optional build hash reported in `/api/v1/hello` when active as root UI. */
	readonly webBuild?: () => Promise<string | undefined>;
	/** Enable SPA fallback to `index.html`. Default: true. */
	readonly spa?: boolean;
	readonly title?: string;
	readonly icon?: string;
	/** Additive CSP policy scoped exclusively to this plugin's UI responses. */
	readonly csp?: PluginCspPolicy;
	/** Eligible to be mounted at `/` when selected or when no explicit root UI is set. */
	readonly rootCandidate?: boolean;
	/** Allow non-owner tailnet teammates (`sharedOperator`). Default: false. */
	readonly allowTeam?: boolean;
	/** Path prefixes served with `immutable` long-term cache headers. Default: `["/_app/", "/assets/"]`. */
	readonly immutablePrefixes?: readonly string[];
}

export interface StartedTransport {
	readonly url: string;
	readonly hosts: string[];
	readonly port: number;
	readonly close: () => Promise<void>;
}

export interface TransportProviderDeps {
	readonly onAddressesChanged: (ips: string[]) => void;
	readonly log: (line: string) => void;
	/** Create a Pulsar HTTP transport attached to the daemon's service & plugin registry. */
	readonly createHttp: (opts: {
		identity: unknown;
		owner: string;
		ownerId?: string;
		hosts: string[];
		port: number;
		tls?: { cert: string; key: string };
		publicName?: string;
		rpId?: string;
	}) => Promise<
		StartedTransport & {
			reloadTls?: () => Promise<void>;
			activeStreamCount: number;
		}
	>;
}

export interface TransportProviderContribution {
	readonly id?: string;
	/** Higher priority wins when multiple transports are registered. */
	readonly priority: number;
	/** `"local"` loopback never hijacks remote approvals or keeps daemon alive alone. */
	readonly mode: "local" | "remote";
	readonly keepAlive?: boolean;
	readonly retryMs?: (attempt: number) => number;
	readonly start: (deps: TransportProviderDeps) => Promise<StartedTransport>;
}

export type MessageSource =
	| "mcp"
	| "cli"
	| "web"
	| "mesh"
	| "schedule"
	| "watcher"
	| (string & {});

export interface BeforeSendContext {
	readonly kind: "send" | "reply" | "operator" | "room";
	readonly fromId: string;
	readonly fromName: string;
	readonly to: string;
	readonly body: string;
	readonly priority: PluginPriority;
	readonly replyTo: string | null;
	readonly roomSlug?: string;
	readonly source?: MessageSource;
	readonly labels?: Readonly<Record<string, string>>;
	readonly depth: number;
}

export type BeforeSendDecision =
	| { readonly action: "allow" }
	| {
			readonly action: "modify";
			readonly body?: string;
			readonly priority?: PluginPriority;
			readonly labels?: Readonly<Record<string, string>>;
	  }
	| {
			readonly action: "reject";
			readonly reason: string;
			readonly respond?: string;
	  };

export type BeforeSendHook = (
	ctx: BeforeSendContext,
) => BeforeSendDecision | Promise<BeforeSendDecision>;

export interface McpToolCallContext {
	readonly principal: PluginPrincipal;
	readonly signal: AbortSignal;
}

export interface McpToolContribution {
	/** Tool name. Third-party plugins are namespaced as `plugin_<id>_<name>`. */
	readonly name: string;
	readonly title: string;
	readonly description: string;
	/** Plain JSON Schema object (`{ type: "object", properties: { ... }, required?: [...] }`). */
	readonly inputSchema: Readonly<Record<string, unknown>>;
	/** Default: `"agent"` (agents, terminal, or verified human). */
	readonly access?: "agent" | "operator" | "any";
	readonly readOnly?: boolean;
	/** Privileged built-in plugins may register an unprefixed tool name. */
	readonly rawName?: boolean;
	readonly handler: (
		args: Record<string, unknown>,
		ctx: McpToolCallContext,
	) => unknown | Promise<unknown>;
}

export interface DoctorCheckResult {
	readonly group: string;
	readonly status: "ok" | "note" | "warn" | "bad";
	readonly label: string;
	readonly detail?: string;
}

export interface DoctorCheckContribution {
	readonly id: string;
	readonly group: string;
	readonly run: () => Promise<DoctorCheckResult[]> | DoctorCheckResult[];
}

export interface WebThemeContribution {
	readonly id: string;
	readonly label: string;
	readonly colorScheme?: "light" | "dark";
	readonly themeColor?: string;
	readonly mode?: "selectable" | "override";
	/** Inline CSS string or path to a CSS file relative to `assetsDir`. */
	readonly css?: string;
	readonly cssFile?: string;
}

export interface WebViewContribution {
	readonly id: string;
	readonly title: string;
	readonly icon?: string;
	readonly order?: number;
	/** Embed a standalone UI (e.g. `"/p/office-3d/"`) inside an iframe view. */
	readonly iframeUrl?: string;
	/** Open `iframeUrl` directly as a full-screen standalone page instead of embedding inside the sidebar layout. */
	readonly fullscreen?: boolean;
	/** Or load a registered ESM module (served from `assetsDir`). */
	readonly module?: string;
}

export interface WebScriptContribution {
	/** Entry script path relative to `assetsDir`. */
	readonly entry: string;
	/** Optional CSS files relative to `assetsDir`. */
	readonly styles?: readonly string[];
}

export interface WebExtensionContribution {
	/** Directory containing browser ESM modules, chunks, and CSS files. */
	readonly assetsDir?: string;
	readonly themes?: readonly WebThemeContribution[];
	readonly views?: readonly WebViewContribution[];
	readonly scripts?: readonly WebScriptContribution[];
}

export interface MeshActionContext {
	readonly peerMachineId: string;
	readonly user: PluginPrincipal;
	readonly verified: boolean;
}

export type MeshActionHandler = (
	params: Record<string, unknown>,
	ctx: MeshActionContext,
) => unknown | Promise<unknown>;

export interface MeshExtensionContribution {
	readonly features?: readonly string[];
	readonly actions?: Readonly<Record<string, MeshActionHandler>>;
}

export interface PoolMachineInfo {
	readonly machineId: string;
	readonly name: string;
	readonly link: string;
	readonly linkSince?: number;
	readonly reason?: string;
	readonly agents: number;
}

export interface MeshServiceApi {
	machines(): PoolMachineInfo[];
	onPeerChange(fn: (machines: PoolMachineInfo[]) => void): () => void;
	callPeer(
		machineId: string,
		pluginId: string,
		action: string,
		params?: Record<string, unknown>,
	): Promise<unknown>;
	broadcastPeer(
		pluginId: string,
		action: string,
		params?: Record<string, unknown>,
	): Promise<
		Array<{
			machineId: string;
			ok: boolean;
			result?: unknown;
			error?: string;
		}>
	>;
}

/** Structural marker for daemon PoolView contributions. */
export type PoolViewContribution = object | null;

// Core extension points.
export const HTTP_ROUTE =
	defineExtensionPoint<HttpRouteContribution>("pulsar.http.route");
export const HTTP_UI =
	defineExtensionPoint<HttpUiContribution>("pulsar.http.ui");
export const HTTP_TRANSPORT =
	defineExtensionPoint<TransportProviderContribution>("pulsar.http.transport");
export const POOL = defineExtensionPoint<PoolViewContribution>("pulsar.pool");
export const RPC = defineExtensionPoint<RpcContribution>("pulsar.rpc");
export const CLI_COMMAND =
	defineExtensionPoint<PluginCommand>("pulsar.cli.command");
export const DOCTOR_CHECK = defineExtensionPoint<DoctorCheckContribution>(
	"pulsar.doctor.check",
);
export const MESSAGE_HOOK = defineExtensionPoint<BeforeSendHook>(
	"pulsar.message.beforeSend",
);
export const MCP_TOOL =
	defineExtensionPoint<McpToolContribution>("pulsar.mcp.tool");

// Built-in plugin extension points & services.
export const WEB_EXTENSION = defineExtensionPoint<WebExtensionContribution>(
	"pulsar.web.extension",
);
export const MESH_EXTENSION = defineExtensionPoint<MeshExtensionContribution>(
	"pulsar.mesh.extension",
);
export const MESH_SERVICE = defineService<MeshServiceApi>(
	"pulsar.mesh.service",
);

export interface PluginCliContext {
	readonly pluginId: PluginId;
	readonly config: Readonly<Record<string, unknown>>;
	call<T = unknown>(
		method: string,
		params?: Record<string, unknown>,
	): Promise<T>;
	pluginUrl(pluginId?: string): Promise<string | null>;
	openUrl(url: string): Promise<boolean>;
}

export interface PluginCommand {
	readonly name: string;
	readonly alias?: string;
	readonly synopsis: string;
	readonly summary: string;
	readonly usage: string;
	readonly hidden?: boolean;
	readonly run: (
		args: string[],
		ctx: PluginCliContext,
		// biome-ignore lint/suspicious/noConfusingVoidType: callback union allows void returns for TS callers
	) => number | void | Promise<number | void>;
}

export interface PluginStorageApi {
	dir(): Promise<string>;
	readJson<T = unknown>(key: string, fallback: T): Promise<T>;
	writeJson(key: string, value: unknown): Promise<void>;
	readText(key: string): Promise<string | null>;
	writeText(key: string, value: string): Promise<void>;
	delete(key: string): Promise<boolean>;
}

export interface PluginAgentSummary {
	readonly id: string;
	readonly name: string;
	readonly harness: string;
	readonly status: string;
	readonly cwd: string | null;
	readonly project: string | null;
	readonly branch: string | null;
	readonly tags: string[];
	readonly activity: string | null;
	readonly lastSeen: number;
}

export interface PluginSendInput {
	readonly to: string;
	readonly body: string;
	readonly priority?: PluginPriority;
	readonly expectReply?: boolean;
}

export interface PluginSpawnInput {
	readonly cwd: string;
	readonly harness?: string;
	readonly profile?: string;
	readonly machine?: string;
	readonly branch?: string;
	readonly base?: string;
	readonly model?: string;
	readonly effort?: string;
	readonly name?: string;
	readonly worktree?: boolean;
	readonly prompt?: string;
}

export interface PluginPulsarApi {
	on(event: string, fn: (data: unknown) => void): () => void;
	onAny(fn: (event: string, data: unknown) => void): () => void;
	/** Emits `plugin:<pluginId>:<name>` on the unified daemon EventBus and plugin SSE. */
	emit(name: string, data: unknown): void;
	send(
		input: PluginSendInput,
	): Promise<{ message: unknown; receipts: unknown[] }>;
	reply(
		messageId: string,
		body: string,
		priority?: PluginPriority,
	): Promise<{ message: unknown; receipts: unknown[] }>;
	postRoom(
		slug: string,
		body: string,
		opts?: { priority?: PluginPriority; title?: string; pinned?: boolean },
	): Promise<unknown>;
	readonly agents: {
		list(selector?: string, includeGone?: boolean): PluginAgentSummary[];
		get(idOrName: string): PluginAgentSummary | undefined;
		stop(idOrName: string): Promise<unknown>;
		spawn(input: PluginSpawnInput): Promise<unknown>;
	};
}

export interface PluginHttpSugarApi {
	route(method: string, path: string, handler: PluginHttpHandler): () => void;
	get(path: string, handler: PluginHttpHandler): () => void;
	post(path: string, handler: PluginHttpHandler): () => void;
	put(path: string, handler: PluginHttpHandler): () => void;
	delete(path: string, handler: PluginHttpHandler): () => void;
	fetch(
		handler: PluginHttpHandler,
		opts?: { allowTeam?: boolean; maxBodyBytes?: number },
	): () => void;
	ui(opts: HttpUiContribution): () => void;
	/** Convenience alias for `ctx.pulsar.emit(event, data)` (streams on `/api/plugins/<id>/events`). */
	emit(event: string, data: unknown): void;
}

export interface PluginRpcSugarApi {
	handle(
		method: string,
		handler: RpcContribution["handler"],
		opts?: { access?: PluginRpcAccess },
	): () => void;
}

export interface PluginJobsApi {
	every(
		name: string,
		intervalMs: number,
		fn: () => unknown,
		opts?: { runNow?: boolean; maxIntervalMs?: number },
	): () => void;
}

export interface PluginContext<TConfig = Record<string, unknown>> {
	readonly id: PluginId;
	readonly config: Readonly<TConfig>;
	readonly machine: string;
	readonly machineId: string;
	readonly version: string;
	readonly log: (line: string) => void;

	/** Primitive 1: Contribute to any extension point (auto-disposed on stop/disable). */
	contribute<T>(point: ExtensionPoint<T>, value: T): () => void;
	/** Primitive 1: Reactively observe all active contributions to an extension point. */
	observe<T>(
		point: ExtensionPoint<T>,
		fn: (
			entries: ReadonlyArray<{ pluginId: PluginId; value: T }>,
			// biome-ignore lint/suspicious/noConfusingVoidType: callback union allows void returns for TS callers
		) => void | (() => void),
	): () => void;
	/** Primitive 1: Publish a singleton service implementation. */
	service<T>(token: ServiceToken<T>, impl: T): () => void;
	/** Primitive 1: Reactively consume a singleton service implementation. */
	use<T>(
		token: ServiceToken<T>,
		// biome-ignore lint/suspicious/noConfusingVoidType: callback union allows void returns for TS callers
		fn: (impl: T) => void | (() => void),
	): () => void;

	/** Primitive 2: Unified event & action bus. */
	readonly pulsar: PluginPulsarApi;
	readonly storage: PluginStorageApi;
	readonly jobs: PluginJobsApi;
	/** Hold the daemon alive (prevent idle exit) while this plugin is active. */
	keepAlive(reason: string): () => void;

	/** Ergonomic sugar over `contribute(HTTP_ROUTE / HTTP_UI / RPC)`. */
	readonly http: PluginHttpSugarApi;
	readonly rpc: PluginRpcSugarApi;
}

export type PluginDaemonCleanup = void | (() => void | Promise<void>);

export interface PulsarPlugin<TConfig = Record<string, unknown>> {
	readonly id: string;
	readonly name?: string;
	readonly version?: string;
	readonly description?: string;
	readonly requires?: readonly string[];
	readonly daemon?: (
		ctx: PluginContext<TConfig>,
	) => PluginDaemonCleanup | Promise<PluginDaemonCleanup>;
	readonly commands?: readonly PluginCommand[];
}

/** Type-safe identity helper for defining a Pulsar plugin. */
export function definePlugin<TConfig = Record<string, unknown>>(
	plugin: PulsarPlugin<TConfig>,
): PulsarPlugin<TConfig> {
	return plugin;
}
