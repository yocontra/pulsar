import { dirname } from "node:path";
import { DaemonLock } from "./daemon-lock.ts";
import { poolConfigPath } from "./federation/config.ts";
import {
	envPort,
	type RemoteConfig,
	type RemoteMcpConfig,
	readSettingsAsync,
	remoteConfig,
	remoteMcpConfig,
} from "./net/config.ts";

export { DaemonLock };

import { daemonLog, flushLog } from "./log.ts";
import { checkedSocketPath, dbPath, ensureDir, socketPath } from "./paths.ts";
import { createKernelHost } from "./plugins/host-adapter.ts";
import { PluginHttpRegistry } from "./plugins/http-registry.ts";
import { INTERNAL_SERVICE } from "./plugins/internal.ts";
import { PluginKernel, type PluginKernelOptions } from "./plugins/kernel.ts";
import { PulsarService, type ServiceOptions } from "./service/index.ts";
import { Store } from "./store.ts";
import { defaultAppRetryMs, HttpHost } from "./transport/host.ts";
import { SocketTransport } from "./transport/socket.ts";
import type { RemoteApp, RemoteOptions } from "./transport/start.ts";
import type { Agent, AppStatus } from "./types.ts";

export { LIMITS } from "./service/limits.ts";

export interface DaemonOptions {
	socket?: string;
	db?: string;
	scan?: boolean;
	serviceMode?: boolean;
	machine?: string;
	lock?: DaemonLock;
	remote?: RemoteConfig;
	remoteMcp?: RemoteMcpConfig;
	/** Explicitly enable/disable HTTP serving or pick a port (default: enabled when plugins want HTTP). */
	http?: false | { port?: number };
	/** Configure the daemon PluginKernel (inline plugins, custom plugins.json path, disabled built-ins). */
	plugins?: PluginKernelOptions;
	approvals?: ServiceOptions["approvals"];
	delivery?: ServiceOptions["delivery"];
	presence?: ServiceOptions["presence"];
	serverInteractions?: boolean;
	startRemote?: (
		service: PulsarService,
		cfg: Exclude<RemoteConfig, { mode: "off" }>,
		opts: RemoteOptions,
	) => Promise<RemoteApp>;
	appRetryMs?: (attempt: number) => number;
}

export function appRetryMs(attempt: number): number {
	return defaultAppRetryMs(attempt);
}

export class Daemon {
	readonly store: Store;
	readonly service: PulsarService;
	readonly plugins: PluginKernel;
	readonly pluginHttp: PluginHttpRegistry;
	private readonly transport: SocketTransport;
	private httpHost: HttpHost | null = null;
	private remote: RemoteConfig;
	private readonly remoteGiven: boolean;
	private remoteMcp: RemoteMcpConfig;
	private readonly remoteMcpGiven: boolean;
	private remoteMcpServer:
		| import("./transport/remote-mcp.ts").RemoteMcpTransport
		| null = null;
	private readonly startRemoteFn: DaemonOptions["startRemote"];
	private readonly retryMs: (attempt: number) => number;
	private readonly httpOpt: DaemonOptions["http"];
	private readonly pluginOpts: PluginKernelOptions;
	private stopping: Promise<void> | null = null;
	private readonly lock: DaemonLock;
	private watch: ReturnType<typeof setInterval> | null = null;
	private started = false;
	private coreServiceDispose: (() => void) | null = null;
	onOrphan: () => void = () => {};
	private readonly serviceMode: boolean;

	constructor(opts: DaemonOptions = {}) {
		this.store = new Store(opts.db ?? dbPath());
		this.service = new PulsarService({
			store: this.store,
			scan: opts.scan ?? process.env.PULSAR_NO_SCAN !== "1",
			search: {
				off: /^(1|true|yes)$/i.test(process.env.PULSAR_NO_SEARCH ?? ""),
			},
			serviceMode: opts.serviceMode ?? false,
			appStatus: () => this.appStatus(),
			onShutdown: () =>
				setTimeout(
					() =>
						void this.stop()
							.then(flushLog)
							.finally(() => process.exit(0)),
					50,
				).unref(),
			...(opts.machine ? { machine: opts.machine } : {}),
			approvals: {
				appServed: () => this.httpHost?.isRemoteServed() ?? false,
				appStarting: () => this.httpHost?.isRemoteStarting() ?? false,
				...opts.approvals,
			},
			pool: { mirror: poolConfigPath() },
			...(opts.delivery ? { delivery: opts.delivery } : {}),
			...(opts.presence ? { presence: opts.presence } : {}),
			...(opts.serverInteractions !== undefined
				? { serverInteractions: opts.serverInteractions }
				: {}),
		});
		this.transport = new SocketTransport(
			this.service,
			opts.socket ?? socketPath(),
		);
		this.lock = opts.lock ?? new DaemonLock(this.transport.path);
		this.service.registry.discoverySocket = this.transport.path;
		this.remote = opts.remote ?? { mode: "off" };
		this.remoteGiven = opts.remote !== undefined;
		this.remoteMcp = opts.remoteMcp ?? { enabled: false, port: 7338 };
		this.remoteMcpGiven = opts.remoteMcp !== undefined;
		this.httpOpt = opts.http;
		this.pluginOpts = opts.plugins ?? {};
		this.serviceMode = opts.serviceMode ?? false;
		this.startRemoteFn = opts.startRemote;
		this.retryMs = opts.appRetryMs ?? appRetryMs;

		this.pluginHttp = new PluginHttpRegistry({ events: this.service.events });
		this.plugins = new PluginKernel(createKernelHost(this.service), {
			readSettings: readSettingsAsync,
			...this.pluginOpts,
			legacyRemoteMode: this.remoteGiven ? this.remote.mode : undefined,
			onChanged: () => {
				this.pluginHttp.syncRootUiFromKernel();
				void this.httpHost?.reconcile();
				this.pluginOpts.onChanged?.();
			},
		});
		this.pluginHttp.attachKernel(this.plugins, this.service.events);

		// Bridge `plugins.*` management RPCs on PulsarService.
		this.service.pluginApi = {
			list: () => this.plugins.list(),
			enable: async (id) => {
				const list = await this.plugins.enable(id);
				await this.httpHost?.reconcile();
				return list;
			},
			disable: async (id) => {
				const list = await this.plugins.disable(id);
				await this.httpHost?.reconcile();
				return list;
			},
			setRootUi: async (id) => {
				const res = await this.plugins.setRootUi(id);
				this.pluginHttp.setRootUiPreference(res.rootUi);
				await this.httpHost?.reconcile();
				return res;
			},
			reload: async (id) => {
				const list = await this.plugins.reload(id);
				await this.httpHost?.reconcile();
				return list;
			},
			summary: () => ({
				rootUi: this.pluginHttp.resolveRootUi()?.pluginId ?? null,
				items: this.plugins.list().map((p) => ({
					id: p.id,
					enabled: p.enabled,
					state: p.status.state,
				})),
			}),
		};
	}

	async start(): Promise<boolean> {
		await this.store.secure();
		if (!this.remoteGiven || !this.remoteMcpGiven) {
			const settings = await readSettingsAsync();
			if (!this.remoteGiven) this.remote = remoteConfig(process.env, settings);
			if (!this.remoteMcpGiven)
				this.remoteMcp = remoteMcpConfig(process.env, settings);
		}
		if (this.transport.path === socketPath()) await checkedSocketPath();
		else await ensureDir(dirname(this.transport.path));
		if (!(await this.lock.owns()) && !(await this.lock.acquire())) return false;
		let listening = false;
		try {
			listening = await this.transport.listen();
		} finally {
			if (!listening) await this.lock.release();
		}
		if (!listening) return false;
		let checking = false;
		this.watch = setInterval(async () => {
			if (this.stopping || checking) return;
			checking = true;
			try {
				const owns = await this.lock.owns();
				if (owns && (await this.transport.ownsPath())) return;
				if (this.stopping) return;
				daemonLog(
					`daemon ${process.pid}: lost ${owns ? "its socket" : "its lock"} to another daemon; stopping`,
				);
				void this.stop({ orphaned: true }).then(() => this.onOrphan());
			} finally {
				checking = false;
			}
		}, 2000);
		this.watch.unref();
		this.started = true;
		this.service.start();

		// Determine HTTP host mode: honor explicit `http: false` and legacy test
		// callers passing `remote: { mode: "off" }` without `http` / `plugins`.
		const legacyOffDefault =
			this.httpOpt === undefined &&
			this.remoteGiven &&
			this.remote.mode === "off" &&
			!this.pluginOpts.inlinePlugins?.length &&
			!this.pluginOpts.pluginsFile;
		const httpEnabled = this.httpOpt !== false && !legacyOffDefault;
		const httpPort =
			typeof this.httpOpt === "object" && this.httpOpt.port !== undefined
				? this.httpOpt.port
				: this.remote.mode !== "off"
					? this.remote.port
					: envPort(process.env);

		this.httpHost = new HttpHost({
			service: this.service,
			plugins: this.pluginHttp,
			kernel: this.plugins,
			enabled: httpEnabled,
			port: httpPort,
			...(this.remote.mode === "dev" ? { devRemote: this.remote } : {}),
			...(this.startRemoteFn
				? {
						legacyStartRemote: this.startRemoteFn,
						legacyRemote: this.remote,
					}
				: {}),
			appRetryMs: this.retryMs,
		});

		// Provide internal service token so built-in `mesh` consumes it via `ctx.use()`.
		this.coreServiceDispose = this.plugins.registerHostService(
			INTERNAL_SERVICE,
			this.service,
		);
		await this.plugins.start();
		// Fire-and-forget: matches original `serveApp()` so slow/retrying remote
		// transports (e.g. Tailscale not ready) never block `daemon.start()`.
		void this.httpHost.start();
		if (this.remoteMcp.enabled) await this.serveRemoteMcp();
		return true;
	}

	private async serveRemoteMcp(): Promise<void> {
		if (this.stopping || !this.remoteMcp.enabled || this.remoteMcpServer)
			return;
		try {
			const { RemoteMcpTransport } = await import("./transport/remote-mcp.ts");
			const server = new RemoteMcpTransport(this.service, {
				port: this.remoteMcp.port,
				...(this.remoteMcp.publicUrl
					? { publicUrl: this.remoteMcp.publicUrl }
					: {}),
			});
			await server.listen();
			if (this.stopping) {
				await server.close();
				return;
			}
			this.remoteMcpServer = server;
			this.service.onRemoteMcpRevoke = (tokenId) =>
				server.revokeTokenSessions(tokenId);
			daemonLog(`remote-mcp at ${server.url}`);
		} catch (e) {
			daemonLog(`remote-mcp not started: ${(e as Error).message}`);
		}
	}

	appStatus(): AppStatus {
		return this.httpHost?.appStatus() ?? { state: "off" };
	}

	stop(opts: { orphaned?: boolean } = {}): Promise<void> {
		this.stopping ??= Promise.resolve().then(() => this.shutdown(opts));
		return this.stopping;
	}

	private async shutdown(opts: { orphaned?: boolean }) {
		if (this.watch) clearInterval(this.watch);
		await this.plugins.stop();
		this.coreServiceDispose?.();
		this.coreServiceDispose = null;
		this.pluginHttp.detach();
		await this.httpHost?.close();
		this.httpHost = null;
		this.service.stop();
		this.service.onRemoteMcpRevoke = () => {};
		await this.remoteMcpServer?.close();
		this.remoteMcpServer = null;
		if (opts.orphaned) this.transport.abandon();
		else if (this.started) await this.transport.close();
		try {
			this.store.close();
		} finally {
			await this.lock.release();
		}
	}

	idleTooLong(now = Date.now()) {
		if (this.plugins.hasKeepAlive()) return false;
		if (this.remote.mode !== "off") return false;
		if (this.remoteMcpServer) return false;
		if ((this.httpHost?.activeStreamCount ?? 0) > 0) return false;
		return this.service.idleTooLong(now);
	}

	live(): Agent[] {
		return this.service.registry.live();
	}
}
