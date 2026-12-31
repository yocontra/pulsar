import { daemonLog } from "../log.ts";
import type { Settings } from "../net/config.ts";
import {
	type ExtensionPoint,
	HTTP_ROUTE,
	HTTP_UI,
	type HttpRouteContribution,
	type HttpUiContribution,
	MCP_TOOL,
	type McpToolContribution,
	MESSAGE_HOOK,
	type PluginContext,
	type PluginHttpHandler,
	type PluginId,
	type PluginPriority,
	type PluginRpcAccess,
	type PluginSendInput,
	type PluginSpawnInput,
	POOL,
	type PoolViewContribution,
	type PulsarPlugin,
	parsePluginId,
	RPC,
	type RpcContribution,
	type ServiceToken,
} from "../plugin-sdk.ts";
import { VERSION } from "../version.ts";
import {
	isBuiltinPluginId,
	type PlannedPlugin,
	type PluginPlan,
	readPluginsFileAsync,
	resolvePluginPlan,
	writePluginsFileAsync,
} from "./config.ts";
import { loadPluginModule } from "./loader.ts";
import { createPluginStorage } from "./storage.ts";

export type PluginStatus =
	| { state: "disabled" }
	| { state: "loading" }
	| { state: "active"; startedAt: number }
	| { state: "failed"; error: string; failedAt: number };

export interface PluginRecordInfo {
	id: string;
	name: string;
	version?: string;
	description?: string;
	source: "builtin" | "npm" | "local";
	enabled: boolean;
	status: PluginStatus;
	requires?: string[];
	config: Record<string, unknown>;
}

interface ContributionEntry {
	pluginId: PluginId;
	value: unknown;
	dispose: () => void;
}

interface ObserverEntry {
	pluginId: PluginId;
	fn: (
		entries: ReadonlyArray<{ pluginId: PluginId; value: unknown }>,
		// biome-ignore lint/suspicious/noConfusingVoidType: callback union allows void returns
	) => void | (() => void);
	cleanup?: () => void;
	active: boolean;
}

interface ServiceConsumerEntry {
	pluginId: PluginId;
	// biome-ignore lint/suspicious/noConfusingVoidType: callback union allows void returns
	fn: (impl: unknown) => void | (() => void);
	cleanup?: () => void;
	active: boolean;
}

const missingRequirement = (id: string) =>
	`required plugin "${id}" is not active`;

interface ManagedPlugin {
	planned: PlannedPlugin;
	meta: {
		name: string;
		version?: string;
		description?: string;
		requires?: readonly string[];
	};
	status: PluginStatus;
	disposers: Array<() => void | Promise<void>>;
	entryPath: string | null;
}

export interface PluginKernelHost {
	readonly machine: string;
	readonly machineId: string;
	readonly events: {
		onAny(fn: (event: string, data: unknown) => void): () => void;
		on(event: string, fn: (data: unknown) => void): () => void;
		emitPlugin(pluginId: string, event: string, data: unknown): void;
	};
	readonly jobs: {
		every(
			name: string,
			intervalMs: number,
			fn: () => unknown,
			opts?: { runNow?: boolean; maxIntervalMs?: number },
		): () => void;
	};
	send(
		pluginId: string,
		input: PluginSendInput,
	): Promise<{ message: unknown; receipts: unknown[] }>;
	reply(
		pluginId: string,
		messageId: string,
		body: string,
		priority?: PluginPriority,
	): Promise<{ message: unknown; receipts: unknown[] }>;
	postRoom(
		pluginId: string,
		slug: string,
		body: string,
		opts?: { priority?: PluginPriority; title?: string; pinned?: boolean },
	): Promise<unknown>;
	listAgents(
		selector?: string,
		includeGone?: boolean,
	): Array<{
		id: string;
		name: string;
		harness: string;
		status: string;
		cwd: string | null;
		project: string | null;
		branch: string | null;
		tags: string[];
		activity: string | null;
		lastSeen: number;
	}>;
	getAgent(idOrName: string):
		| {
				id: string;
				name: string;
				harness: string;
				status: string;
				cwd: string | null;
				project: string | null;
				branch: string | null;
				tags: string[];
				activity: string | null;
				lastSeen: number;
		  }
		| undefined;
	stopAgent(pluginId: string, idOrName: string): Promise<unknown>;
	spawnAgent(pluginId: string, input: PluginSpawnInput): Promise<unknown>;
	registerRpc?(
		method: string,
		access: PluginRpcAccess,
		handler: RpcContribution["handler"],
	): () => void;
	registerBeforeSend?(
		pluginId: string,
		hook: (ctx: unknown) => unknown,
	): () => void;
	registerMcpTool?(
		pluginId: string,
		name: string,
		tool: McpToolContribution,
	): () => void;
	registerPool?(pluginId: string, pool: PoolViewContribution): () => void;
}

export interface PluginKernelOptions {
	pluginsFile?: string;
	readSettings?: () => Promise<Settings>;
	env?: NodeJS.ProcessEnv;
	disableBuiltins?: readonly string[];
	legacyRemoteMode?: "off" | "dev" | "tailscale";
	/** Extra in-process plugins to load (great for tests and embeddings). */
	inlinePlugins?: readonly PulsarPlugin[];
	builtinLoader?: (id: string) => Promise<PulsarPlugin>;
	onChanged?: () => void;
	log?: (line: string) => void;
	stopTimeoutMs?: number;
}

const DEFAULT_STOP_TIMEOUT_MS = 5000;

function withTimeout<T>(
	promise: Promise<T> | T,
	ms: number,
	label: string,
	log: (line: string) => void = daemonLog,
	// biome-ignore lint/suspicious/noConfusingVoidType: timeout resolves with void
): Promise<T | void> {
	let t: ReturnType<typeof setTimeout> | undefined;
	const settled = Promise.resolve(promise).finally(() => {
		if (t) clearTimeout(t);
	});
	const timeout = new Promise<void>((resolve) => {
		t = setTimeout(() => {
			log(`plugin cleanup timed out (${ms}ms): ${label}`);
			resolve();
		}, ms);
		t.unref?.();
	});
	return Promise.race([settled, timeout]);
}

function safeCall(log: (line: string) => void, label: string, fn: () => void) {
	try {
		fn();
	} catch (err) {
		log(
			`plugin error (${label}): ${err instanceof Error ? err.message : String(err)}`,
		);
	}
}

export class PluginKernel {
	private readonly host: PluginKernelHost;
	private readonly opts: PluginKernelOptions;
	private readonly log: (line: string) => void;
	private readonly stopTimeoutMs: number;

	private readonly contributions = new Map<string, ContributionEntry[]>();
	private readonly observers = new Map<string, Set<ObserverEntry>>();
	private readonly services = new Map<
		string,
		{ pluginId: PluginId; impl: unknown }
	>();
	private readonly serviceConsumers = new Map<
		string,
		Set<ServiceConsumerEntry>
	>();
	private readonly keepAlives = new Map<string, Set<string>>();
	private readonly managed = new Map<PluginId, ManagedPlugin>();
	private readonly inlineById = new Map<string, PulsarPlugin>();

	private plan: PluginPlan = { plugins: [], rootUi: undefined };
	private opChain: Promise<void> = Promise.resolve();
	private stopped = false;

	constructor(host: PluginKernelHost, opts: PluginKernelOptions = {}) {
		this.host = host;
		this.opts = opts;
		this.log = opts.log ?? daemonLog;
		this.stopTimeoutMs = opts.stopTimeoutMs ?? DEFAULT_STOP_TIMEOUT_MS;
		for (const p of opts.inlinePlugins ?? []) {
			this.inlineById.set(p.id, p);
		}
	}

	get rootUiPreference(): string | null | undefined {
		return this.plan.rootUi;
	}

	hasKeepAlive(): boolean {
		for (const reasons of this.keepAlives.values()) {
			if (reasons.size > 0) return true;
		}
		return false;
	}

	getContributions<T>(
		point: ExtensionPoint<T>,
	): ReadonlyArray<{ pluginId: PluginId; value: T }> {
		const list = this.contributions.get(point.id) ?? [];
		return list.map((e) => ({ pluginId: e.pluginId, value: e.value as T }));
	}

	/** Core/host observation of any extension point. */
	observePoint<T>(
		point: ExtensionPoint<T>,
		fn: (
			entries: ReadonlyArray<{ pluginId: PluginId; value: T }>,
			// biome-ignore lint/suspicious/noConfusingVoidType: callback union allows void returns
		) => void | (() => void),
	): () => void {
		return this.addObserver("core" as PluginId, point, fn);
	}

	getService<T>(token: ServiceToken<T>): T | undefined {
		return this.services.get(token.id)?.impl as T | undefined;
	}

	/** Core/host registration of an internal singleton service. */
	registerHostService<T>(token: ServiceToken<T>, impl: T): () => void {
		return this.addService("core" as PluginId, token, impl);
	}

	/** Core/host observation of a singleton service. */
	useService<T>(
		token: ServiceToken<T>,
		// biome-ignore lint/suspicious/noConfusingVoidType: callback union allows void returns
		fn: (impl: T) => void | (() => void),
	): () => void {
		return this.addServiceConsumer("core" as PluginId, token, fn);
	}

	getPluginMeta(
		id: string,
	): { name: string; version?: string; description?: string } | undefined {
		const m = this.managed.get(id as PluginId);
		return m?.meta;
	}

	list(): PluginRecordInfo[] {
		const out: PluginRecordInfo[] = [];
		for (const m of this.managed.values()) {
			out.push({
				id: m.planned.id,
				name: m.meta.name,
				...(m.meta.version ? { version: m.meta.version } : {}),
				...(m.meta.description ? { description: m.meta.description } : {}),
				source: m.planned.source.kind,
				enabled: m.planned.enabled,
				status: m.status,
				...(m.meta.requires?.length ? { requires: [...m.meta.requires] } : {}),
				config: { ...m.planned.config },
			});
		}
		return out;
	}

	private enqueue<T>(fn: () => Promise<T>): Promise<T> {
		const run = this.opChain.then(fn, fn);
		this.opChain = run.then(
			() => {},
			() => {},
		);
		return run;
	}

	async start(): Promise<void> {
		return this.enqueue(async () => {
			this.stopped = false;
			await this.loadPlanFromDisk();
			await this.activatePlannedPlugins(false);
			this.opts.onChanged?.();
		});
	}

	async stop(): Promise<void> {
		return this.enqueue(async () => {
			this.stopped = true;
			const ids = [...this.managed.keys()].reverse();
			for (const id of ids) {
				await this.deactivatePlugin(id);
			}
			this.keepAlives.clear();
		});
	}

	async reload(id?: string): Promise<PluginRecordInfo[]> {
		return this.enqueue(async () => {
			if (this.stopped) return this.list();
			await this.loadPlanFromDisk();
			if (id) {
				const pid = parsePluginId(id);
				if (!pid) throw new Error(`invalid plugin id "${id}"`);
				await this.deactivatePlugin(pid);
				const planned = this.plan.plugins.find((p) => p.id === pid);
				if (planned?.enabled) {
					await this.activateSingle(planned, true);
					await this.startDependents(pid);
				} else if (planned) {
					this.ensureManagedRecord(planned).status = { state: "disabled" };
				}
			} else {
				const ids = [...this.managed.keys()].reverse();
				for (const existing of ids) {
					await this.deactivatePlugin(existing);
				}
				await this.activatePlannedPlugins(true);
			}
			this.opts.onChanged?.();
			return this.list();
		});
	}

	async enable(id: string): Promise<PluginRecordInfo[]> {
		return this.enqueue(async () => {
			const pid = parsePluginId(id);
			if (!pid) throw new Error(`invalid plugin id "${id}"`);
			const file = await readPluginsFileAsync(this.opts.pluginsFile);
			const existing = file.plugins[pid] ?? {};
			if (
				!isBuiltinPluginId(pid) &&
				!existing.package &&
				!existing.path &&
				!this.inlineById.has(pid)
			) {
				throw new Error(`plugin "${pid}" is not installed`);
			}
			file.plugins[pid] = {
				...existing,
				...(isBuiltinPluginId(pid) ? { source: "builtin" } : {}),
				enabled: true,
			};
			await writePluginsFileAsync(file, this.opts.pluginsFile);
			await this.loadPlanFromDisk();
			const planned = this.plan.plugins.find((p) => p.id === pid);
			if (planned?.enabled && !this.stopped) {
				await this.deactivatePlugin(pid);
				await this.activateSingle(planned, false);
				await this.startDependents(pid);
			}
			this.opts.onChanged?.();
			return this.list();
		});
	}

	async disable(id: string): Promise<PluginRecordInfo[]> {
		return this.enqueue(async () => {
			const pid = parsePluginId(id);
			if (!pid) throw new Error(`invalid plugin id "${id}"`);
			const file = await readPluginsFileAsync(this.opts.pluginsFile);
			const existing = file.plugins[pid] ?? {};
			file.plugins[pid] = {
				...existing,
				...(isBuiltinPluginId(pid) ? { source: "builtin" } : {}),
				enabled: false,
			};
			await writePluginsFileAsync(file, this.opts.pluginsFile);
			await this.loadPlanFromDisk();
			await this.deactivatePlugin(pid);
			const rec = this.managed.get(pid);
			if (rec) {
				rec.planned.enabled = false;
				rec.status = { state: "disabled" };
			}
			this.opts.onChanged?.();
			return this.list();
		});
	}

	async setRootUi(
		target: string | null,
	): Promise<{ rootUi: string | null | undefined }> {
		return this.enqueue(async () => {
			if (target !== null && !parsePluginId(target)) {
				throw new Error(`invalid plugin id "${target}"`);
			}
			const file = await readPluginsFileAsync(this.opts.pluginsFile);
			file.ui = { ...(file.ui ?? {}), root: target };
			await writePluginsFileAsync(file, this.opts.pluginsFile);
			const settings = (await this.opts.readSettings?.()) ?? {};
			this.plan = resolvePluginPlan(file, settings, this.opts.env, {
				disableBuiltins: this.opts.disableBuiltins,
				legacyRemoteMode: this.opts.legacyRemoteMode,
			});
			this.opts.onChanged?.();
			return { rootUi: this.plan.rootUi };
		});
	}

	private async loadPlanFromDisk(): Promise<void> {
		const file = await readPluginsFileAsync(this.opts.pluginsFile);
		const settings = (await this.opts.readSettings?.()) ?? {};
		this.plan = resolvePluginPlan(file, settings, this.opts.env, {
			disableBuiltins: this.opts.disableBuiltins,
			legacyRemoteMode: this.opts.legacyRemoteMode,
		});
		// Include inline plugins passed directly to KernelOptions.
		for (const [rawId, p] of this.inlineById) {
			const pid = parsePluginId(rawId);
			if (!pid) continue;
			if (!this.plan.plugins.some((x) => x.id === pid)) {
				const entry = file.plugins[pid];
				this.plan.plugins.push({
					id: pid,
					source: { kind: "local", path: "<inline>" },
					enabled: entry?.enabled !== false,
					config: { ...(entry?.config ?? {}) },
				});
			}
			void p;
		}
		// Keep records for known plugins; drop uninstalled entries cleanly.
		const plannedIds = new Set(this.plan.plugins.map((p) => p.id));
		for (const existingId of [...this.managed.keys()]) {
			if (!plannedIds.has(existingId)) {
				await this.deactivatePlugin(existingId);
				this.managed.delete(existingId);
			}
		}
		for (const planned of this.plan.plugins) {
			const rec = this.ensureManagedRecord(planned);
			rec.planned = planned;
			if (!planned.enabled) {
				await this.deactivatePlugin(planned.id);
				rec.status = { state: "disabled" };
			}
		}
	}

	private ensureManagedRecord(planned: PlannedPlugin): ManagedPlugin {
		let rec = this.managed.get(planned.id);
		if (!rec) {
			rec = {
				planned,
				meta: { name: planned.id },
				status: planned.enabled ? { state: "loading" } : { state: "disabled" },
				disposers: [],
				entryPath: null,
			};
			this.managed.set(planned.id, rec);
		}
		return rec;
	}

	private async activatePlannedPlugins(bustCache: boolean): Promise<void> {
		const enabled = this.plan.plugins.filter((p) => p.enabled);
		// Pre-load modules so we can respect `requires` ordering.
		const loaded = new Map<
			PluginId,
			{ planned: PlannedPlugin; plugin: PulsarPlugin; entryPath: string | null }
		>();
		for (const planned of enabled) {
			const rec = this.ensureManagedRecord(planned);
			rec.status = { state: "loading" };
			try {
				const inline = this.inlineById.get(planned.id);
				const res = inline
					? { plugin: inline, entryPath: null }
					: await loadPluginModule(planned, {
							bustCache,
							builtinLoader: this.opts.builtinLoader,
						});
				rec.meta = {
					name: res.plugin.name ?? res.plugin.id,
					...(res.plugin.version ? { version: res.plugin.version } : {}),
					...(res.plugin.description
						? { description: res.plugin.description }
						: {}),
					...(res.plugin.requires?.length
						? { requires: res.plugin.requires }
						: {}),
				};
				rec.entryPath = res.entryPath;
				loaded.set(planned.id, {
					planned,
					plugin: res.plugin,
					entryPath: res.entryPath,
				});
			} catch (err) {
				const msg = err instanceof Error ? err.message : String(err);
				rec.status = { state: "failed", error: msg, failedAt: Date.now() };
				this.log(`plugin "${planned.id}" failed to load: ${msg}`);
			}
		}

		// Simple topological sort over `requires`.
		const ordered: PluginId[] = [];
		const visiting = new Set<PluginId>();
		const visited = new Set<PluginId>();
		const visit = (id: PluginId) => {
			if (visited.has(id) || visiting.has(id)) return;
			visiting.add(id);
			const item = loaded.get(id);
			for (const dep of item?.plugin.requires ?? []) {
				const depId = dep as PluginId;
				if (loaded.has(depId)) visit(depId);
			}
			visiting.delete(id);
			visited.add(id);
			ordered.push(id);
		};
		for (const id of loaded.keys()) visit(id);

		for (const id of ordered) {
			const item = loaded.get(id)!;
			await this.startLoadedPlugin(item.planned, item.plugin);
		}
	}

	private async activateSingle(
		planned: PlannedPlugin,
		bustCache: boolean,
	): Promise<void> {
		const rec = this.ensureManagedRecord(planned);
		rec.status = { state: "loading" };
		try {
			const inline = this.inlineById.get(planned.id);
			const res = inline
				? { plugin: inline, entryPath: null }
				: await loadPluginModule(planned, {
						bustCache,
						builtinLoader: this.opts.builtinLoader,
					});
			rec.meta = {
				name: res.plugin.name ?? res.plugin.id,
				...(res.plugin.version ? { version: res.plugin.version } : {}),
				...(res.plugin.description
					? { description: res.plugin.description }
					: {}),
				...(res.plugin.requires?.length
					? { requires: res.plugin.requires }
					: {}),
			};
			rec.entryPath = res.entryPath;
			await this.startLoadedPlugin(planned, res.plugin);
		} catch (err) {
			const msg = err instanceof Error ? err.message : String(err);
			rec.status = { state: "failed", error: msg, failedAt: Date.now() };
			this.log(`plugin "${planned.id}" failed to load: ${msg}`);
		}
	}

	private async startLoadedPlugin(
		planned: PlannedPlugin,
		plugin: PulsarPlugin,
	): Promise<void> {
		const rec = this.ensureManagedRecord(planned);
		// Check hard requirements.
		for (const dep of plugin.requires ?? []) {
			const depRec = this.managed.get(dep as PluginId);
			if (depRec?.status.state !== "active") {
				const reason = missingRequirement(dep);
				rec.status = { state: "failed", error: reason, failedAt: Date.now() };
				this.log(`plugin "${planned.id}" skipped: ${reason}`);
				return;
			}
		}

		const ctx = this.createContext(planned, rec);
		try {
			if (plugin.daemon) {
				const cleanup = await plugin.daemon(ctx);
				if (typeof cleanup === "function") {
					rec.disposers.push(cleanup);
				}
			}
			rec.status = { state: "active", startedAt: Date.now() };
		} catch (err) {
			const msg = err instanceof Error ? err.message : String(err);
			rec.status = { state: "failed", error: msg, failedAt: Date.now() };
			this.log(`plugin "${planned.id}" failed to start: ${msg}`);
			await this.runDisposers(planned.id, rec);
		}
	}

	private async deactivatePlugin(id: PluginId): Promise<void> {
		const rec = this.managed.get(id);
		if (!rec) return;
		for (const [other, dependent] of [...this.managed].reverse()) {
			if (dependent.status.state !== "active") continue;
			if (!dependent.meta.requires?.includes(id)) continue;
			await this.deactivatePlugin(other);
			dependent.status = {
				state: "failed",
				error: missingRequirement(id),
				failedAt: Date.now(),
			};
		}
		await this.runDisposers(id, rec);
		this.keepAlives.delete(id);
	}

	/** Starts the plugins that only waited for `id`, and those that wait for them. */
	private async startDependents(id: PluginId): Promise<void> {
		if (this.managed.get(id)?.status.state !== "active") return;
		for (const [other, rec] of [...this.managed]) {
			if (!rec.planned.enabled || rec.status.state !== "failed") continue;
			if (rec.status.error !== missingRequirement(id)) continue;
			await this.activateSingle(rec.planned, false);
			await this.startDependents(other);
		}
	}

	private async runDisposers(id: PluginId, rec: ManagedPlugin): Promise<void> {
		const disposers = rec.disposers.splice(0).reverse();
		for (const d of disposers) {
			try {
				await withTimeout(d(), this.stopTimeoutMs, id, this.log);
			} catch (err) {
				this.log(
					`plugin "${id}" cleanup failed: ${err instanceof Error ? err.message : String(err)}`,
				);
			}
		}
	}

	private notifyObservers(pointId: string): void {
		const set = this.observers.get(pointId);
		if (!set || set.size === 0) return;
		const snapshot = (this.contributions.get(pointId) ?? []).map((e) => ({
			pluginId: e.pluginId,
			value: e.value,
		}));
		for (const obs of [...set]) {
			if (!obs.active) continue;
			safeCall(this.log, `${obs.pluginId}:observe:${pointId}`, () => {
				if (obs.cleanup) {
					const prev = obs.cleanup;
					obs.cleanup = undefined;
					prev();
				}
				const res = obs.fn(snapshot);
				if (typeof res === "function") obs.cleanup = res;
			});
		}
	}

	private addContribution<T>(
		pluginId: PluginId,
		point: ExtensionPoint<T>,
		value: T,
	): () => void {
		let list = this.contributions.get(point.id);
		if (!list) {
			list = [];
			this.contributions.set(point.id, list);
		}
		let disposed = false;
		let extraCleanup: (() => void) | undefined;

		// Core bridge for RPC & MESSAGE_HOOK contributions.
		if (point.id === RPC.id && this.host.registerRpc) {
			const rpc = value as RpcContribution;
			if (rpc.rawMethod && !isBuiltinPluginId(pluginId)) {
				throw new Error(
					`plugin "${pluginId}" cannot register unprefixed RPC method "${rpc.method}"`,
				);
			}
			const method = rpc.rawMethod
				? rpc.method
				: `plugin.${pluginId}.${rpc.method}`;
			extraCleanup = this.host.registerRpc(
				method,
				rpc.access ?? "operator",
				rpc.handler,
			);
		} else if (point.id === MESSAGE_HOOK.id && this.host.registerBeforeSend) {
			extraCleanup = this.host.registerBeforeSend(
				pluginId,
				value as (ctx: unknown) => unknown,
			);
		} else if (point.id === MCP_TOOL.id && this.host.registerMcpTool) {
			const mcpTool = value as McpToolContribution;
			if (mcpTool.rawName && !isBuiltinPluginId(pluginId)) {
				throw new Error(
					`plugin "${pluginId}" cannot register unprefixed MCP tool "${mcpTool.name}"`,
				);
			}
			const name =
				mcpTool.rawName && isBuiltinPluginId(pluginId)
					? mcpTool.name
					: `plugin_${pluginId.replace(/-/g, "_")}_${mcpTool.name.replace(/-/g, "_")}`;
			extraCleanup = this.host.registerMcpTool(pluginId, name, mcpTool);
		} else if (point.id === POOL.id && this.host.registerPool) {
			extraCleanup = this.host.registerPool(
				pluginId,
				value as PoolViewContribution,
			);
		}

		const dispose = () => {
			if (disposed) return;
			disposed = true;
			const cur = this.contributions.get(point.id);
			if (cur) {
				const idx = cur.indexOf(entry);
				if (idx >= 0) cur.splice(idx, 1);
			}
			extraCleanup?.();
			this.notifyObservers(point.id);
		};
		const entry: ContributionEntry = { pluginId, value, dispose };
		list.push(entry);
		this.notifyObservers(point.id);
		return dispose;
	}

	private addObserver<T>(
		pluginId: PluginId,
		point: ExtensionPoint<T>,
		fn: (
			entries: ReadonlyArray<{ pluginId: PluginId; value: T }>,
			// biome-ignore lint/suspicious/noConfusingVoidType: callback union allows void returns
		) => void | (() => void),
	): () => void {
		let set = this.observers.get(point.id);
		if (!set) {
			set = new Set();
			this.observers.set(point.id, set);
		}
		const obs: ObserverEntry = {
			pluginId,
			fn: fn as ObserverEntry["fn"],
			active: true,
		};
		set.add(obs);
		// Initial delivery with current contributions.
		const snapshot = (this.contributions.get(point.id) ?? []).map((e) => ({
			pluginId: e.pluginId,
			value: e.value,
		}));
		safeCall(this.log, `${pluginId}:observe:${point.id}`, () => {
			const res = obs.fn(snapshot);
			if (typeof res === "function") obs.cleanup = res;
		});
		return () => {
			if (!obs.active) return;
			obs.active = false;
			set.delete(obs);
			if (obs.cleanup) {
				const prev = obs.cleanup;
				obs.cleanup = undefined;
				safeCall(this.log, `${pluginId}:observe-cleanup:${point.id}`, prev);
			}
		};
	}

	private notifyServiceConsumers(tokenId: string): void {
		const set = this.serviceConsumers.get(tokenId);
		if (!set || set.size === 0) return;
		const svc = this.services.get(tokenId);
		for (const c of [...set]) {
			if (!c.active) continue;
			safeCall(this.log, `${c.pluginId}:use:${tokenId}`, () => {
				if (c.cleanup) {
					const prev = c.cleanup;
					c.cleanup = undefined;
					prev();
				}
				if (svc) {
					const res = c.fn(svc.impl);
					if (typeof res === "function") c.cleanup = res;
				}
			});
		}
	}

	private addService<T>(
		pluginId: PluginId,
		token: ServiceToken<T>,
		impl: T,
	): () => void {
		const existing = this.services.get(token.id);
		if (existing && existing.pluginId !== pluginId) {
			throw new Error(
				`service "${token.id}" is already provided by plugin "${existing.pluginId}"`,
			);
		}
		const entry = { pluginId, impl };
		this.services.set(token.id, entry);
		this.notifyServiceConsumers(token.id);
		let disposed = false;
		return () => {
			if (disposed) return;
			disposed = true;
			if (this.services.get(token.id) === entry) {
				this.services.delete(token.id);
				this.notifyServiceConsumers(token.id);
			}
		};
	}

	private addServiceConsumer<T>(
		pluginId: PluginId,
		token: ServiceToken<T>,
		// biome-ignore lint/suspicious/noConfusingVoidType: callback union allows void returns
		fn: (impl: T) => void | (() => void),
	): () => void {
		let set = this.serviceConsumers.get(token.id);
		if (!set) {
			set = new Set();
			this.serviceConsumers.set(token.id, set);
		}
		const consumer: ServiceConsumerEntry = {
			pluginId,
			fn: fn as ServiceConsumerEntry["fn"],
			active: true,
		};
		set.add(consumer);
		const svc = this.services.get(token.id);
		if (svc) {
			safeCall(this.log, `${pluginId}:use:${token.id}`, () => {
				const res = consumer.fn(svc.impl);
				if (typeof res === "function") consumer.cleanup = res;
			});
		}
		return () => {
			if (!consumer.active) return;
			consumer.active = false;
			set.delete(consumer);
			if (consumer.cleanup) {
				const prev = consumer.cleanup;
				consumer.cleanup = undefined;
				safeCall(this.log, `${pluginId}:use-cleanup:${token.id}`, prev);
			}
		};
	}

	private createContext(
		planned: PlannedPlugin,
		rec: ManagedPlugin,
	): PluginContext {
		const id = planned.id;
		const track = (d: () => void): (() => void) => {
			rec.disposers.push(d);
			return () => {
				const idx = rec.disposers.indexOf(d);
				if (idx >= 0) rec.disposers.splice(idx, 1);
				d();
			};
		};

		const routeTable: Array<{
			method: string;
			pattern: string;
			handler: PluginHttpHandler;
		}> = [];
		let sugarRouteDispose: (() => void) | null = null;

		const ensureSugarRoute = () => {
			if (sugarRouteDispose) return;
			const contribution: HttpRouteContribution = {
				fetch: async (req, rctx) => {
					const method = req.method.toUpperCase();
					const path = rctx.path;
					for (const r of routeTable) {
						if (r.method !== "*" && r.method !== method) continue;
						const matched = matchRoutePath(r.pattern, path);
						if (!matched) continue;
						return r.handler(req, { ...rctx, params: matched });
					}
					return Response.json(
						{
							error: {
								code: "not_found",
								message: `no route ${method} ${path}`,
							},
						},
						{ status: 404 },
					);
				},
			};
			sugarRouteDispose = track(
				this.addContribution(id, HTTP_ROUTE, contribution),
			);
		};

		const addRoute = (
			method: string,
			path: string,
			handler: PluginHttpHandler,
		) => {
			ensureSugarRoute();
			const entry = {
				method: method.toUpperCase(),
				pattern: path.startsWith("/") ? path : `/${path}`,
				handler,
			};
			routeTable.push(entry);
			return () => {
				const idx = routeTable.indexOf(entry);
				if (idx >= 0) routeTable.splice(idx, 1);
			};
		};

		const host = this.host;
		const log = (line: string) => this.log(`[plugin:${id}] ${line}`);

		return {
			id,
			config: Object.freeze({ ...planned.config }),
			get machine() {
				return host.machine;
			},
			get machineId() {
				return host.machineId;
			},
			version: VERSION,
			log,

			contribute: (point, value) =>
				track(this.addContribution(id, point, value)),
			observe: (point, fn) => track(this.addObserver(id, point, fn)),
			service: (token, impl) => track(this.addService(id, token, impl)),
			use: (token, fn) => track(this.addServiceConsumer(id, token, fn)),

			pulsar: {
				on: (event, fn) =>
					track(
						host.events.on(event, (data) =>
							safeCall(log, `event:${event}`, () => fn(data)),
						),
					),
				onAny: (fn) =>
					track(
						host.events.onAny((event, data) =>
							safeCall(log, `event:${event}`, () => fn(event, data)),
						),
					),
				emit: (name, data) => host.events.emitPlugin(id, name, data),
				send: (input) => host.send(id, input),
				reply: (messageId, body, priority) =>
					host.reply(id, messageId, body, priority),
				postRoom: (slug, body, opts) => host.postRoom(id, slug, body, opts),
				agents: {
					list: (selector, includeGone) =>
						host.listAgents(selector, includeGone),
					get: (idOrName) => host.getAgent(idOrName),
					stop: (idOrName) => host.stopAgent(id, idOrName),
					spawn: (input) => host.spawnAgent(id, input),
				},
			},

			storage: createPluginStorage(id),

			jobs: {
				every: (name, intervalMs, fn, opts) =>
					track(host.jobs.every(`plugin:${id}:${name}`, intervalMs, fn, opts)),
			},

			keepAlive: (reason) => {
				let set = this.keepAlives.get(id);
				if (!set) {
					set = new Set();
					this.keepAlives.set(id, set);
				}
				set.add(reason);
				const release = () => {
					const cur = this.keepAlives.get(id);
					if (!cur) return;
					cur.delete(reason);
					if (cur.size === 0) this.keepAlives.delete(id);
				};
				return track(release);
			},

			http: {
				route: addRoute,
				get: (path, handler) => addRoute("GET", path, handler),
				post: (path, handler) => addRoute("POST", path, handler),
				put: (path, handler) => addRoute("PUT", path, handler),
				delete: (path, handler) => addRoute("DELETE", path, handler),
				fetch: (handler, opts) =>
					track(
						this.addContribution(id, HTTP_ROUTE, {
							fetch: handler,
							...(opts?.allowTeam !== undefined
								? { allowTeam: opts.allowTeam }
								: {}),
							...(opts?.maxBodyBytes !== undefined
								? { maxBodyBytes: opts.maxBodyBytes }
								: {}),
						}),
					),
				ui: (opts: HttpUiContribution) =>
					track(this.addContribution(id, HTTP_UI, opts)),
				emit: (event, data) => host.events.emitPlugin(id, event, data),
			},

			rpc: {
				handle: (method, handler, opts) =>
					track(
						this.addContribution(id, RPC, {
							method,
							handler,
							...(opts?.access ? { access: opts.access } : {}),
						}),
					),
			},
		};
	}

	/** Exposed for CLI manifest discovery tests. */
	getEntryPath(id: string): string | null {
		return this.managed.get(id as PluginId)?.entryPath ?? null;
	}
}

export function matchRoutePath(
	pattern: string,
	path: string,
): Record<string, string> | null {
	if (pattern === path) return {};
	if (pattern.endsWith("/*")) {
		const prefix = pattern.slice(0, -1);
		if (path.startsWith(prefix) || path === pattern.slice(0, -2)) {
			return { "*": path.slice(prefix.length) };
		}
		return null;
	}
	const patParts = pattern.split("/");
	const pathParts = path.split("/");
	if (patParts.length !== pathParts.length) return null;
	const params: Record<string, string> = {};
	for (let i = 0; i < patParts.length; i++) {
		const p = patParts[i]!;
		const v = pathParts[i]!;
		if (p.startsWith(":")) {
			params[p.slice(1)] = decodeURIComponent(v);
		} else if (p !== v) {
			return null;
		}
	}
	return params;
}
