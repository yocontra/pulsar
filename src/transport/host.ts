import { userInfo } from "node:os";
import { daemonLog } from "../log.ts";
import { envPort, type RemoteConfig } from "../net/config.ts";
import { type IdentityProvider, StaticIdentity } from "../net/identity.ts";
import {
	HTTP_TRANSPORT,
	type StartedTransport,
	type TransportProviderContribution,
} from "../plugin-sdk.ts";
import type { PluginHttpRegistry } from "../plugins/http-registry.ts";
import type { PluginKernel } from "../plugins/kernel.ts";
import type { PulsarService } from "../service/index.ts";
import type { AppStatus } from "../types.ts";
import { HttpTransport } from "./http.ts";
import type { RemoteApp, RemoteOptions } from "./start.ts";

export function defaultAppRetryMs(attempt: number): number {
	return attempt < 6 ? 5_000 : Math.min(15_000 * 2 ** (attempt - 6), 30_000);
}

function localOsLogin(): string {
	try {
		return userInfo().username || "local";
	} catch {
		return "local";
	}
}

export interface HttpHostOptions {
	service: PulsarService;
	plugins: PluginHttpRegistry;
	kernel: PluginKernel;
	port?: number;
	enabled?: boolean;
	devRemote?: Extract<RemoteConfig, { mode: "dev" }>;
	legacyStartRemote?: (
		service: PulsarService,
		cfg: Exclude<RemoteConfig, { mode: "off" }>,
		opts: RemoteOptions,
	) => Promise<RemoteApp>;
	legacyRemote?: RemoteConfig;
	appRetryMs?: (attempt: number) => number;
}

/**
 * Composable HTTP lifecycle host.
 *
 * Selects the highest-priority active `HTTP_TRANSPORT` contribution (e.g. `mesh`
 * Tailscale HTTPS when configured), or falls back to local loopback HTTP when any
 * plugin contributes `HTTP_UI` / `HTTP_ROUTE`, or stays `off` otherwise.
 *
 * All transitions are serialized behind a single async chain so live plugin
 * enable/disable/rebind never races.
 */
export class HttpHost {
	private readonly service: PulsarService;
	private readonly plugins: PluginHttpRegistry;
	private readonly kernel: PluginKernel;
	private readonly enabled: boolean;
	private readonly port: number;
	private readonly devRemote?: Extract<RemoteConfig, { mode: "dev" }>;
	private readonly legacyStartRemote?: HttpHostOptions["legacyStartRemote"];
	private readonly legacyRemote?: RemoteConfig;
	private readonly retryMs: (attempt: number) => number;

	private activeTransport: {
		key: string;
		/** A plugin reload gives a new provider with the same key. */
		provider?: TransportProviderContribution;
		mode: "local" | "dev" | "remote";
		started: StartedTransport;
		activeStreams: () => number;
	} | null = null;
	private app: AppStatus = { state: "off" };
	private retryTimer: ReturnType<typeof setTimeout> | null = null;
	private retryingKey: string | null = null;
	private failedKey: string | null = null;
	private attempt = 0;
	private stopped = false;
	private chain: Promise<void> = Promise.resolve();
	private unsubTransport: (() => void) | null = null;

	constructor(opts: HttpHostOptions) {
		this.service = opts.service;
		this.plugins = opts.plugins;
		this.kernel = opts.kernel;
		this.enabled = opts.enabled !== false;
		this.port = opts.port ?? envPort(process.env);
		this.devRemote = opts.devRemote;
		this.legacyStartRemote = opts.legacyStartRemote;
		this.legacyRemote = opts.legacyRemote;
		this.retryMs = opts.appRetryMs ?? defaultAppRetryMs;
	}

	start() {
		this.stopped = false;
		this.plugins.setOnChanged(() => void this.reconcile());
		this.unsubTransport = this.kernel.observePoint(HTTP_TRANSPORT, () => {
			void this.reconcile();
		});
		return this.reconcile();
	}

	appStatus(): AppStatus {
		return this.app;
	}

	isRemoteServed(): boolean {
		return (
			!this.stopped &&
			this.activeTransport !== null &&
			this.activeTransport.mode !== "local"
		);
	}

	isRemoteStarting(): boolean {
		if (this.stopped) return false;
		if (this.app.state === "retrying") return true;
		if (this.app.state === "starting" && this.app.mode === "remote")
			return true;
		return false;
	}

	get activeStreamCount(): number {
		const hubCount = this.activeTransport?.activeStreams() ?? 0;
		return hubCount + this.plugins.activeStreamCount;
	}

	private clearRetry() {
		if (this.retryTimer) {
			clearTimeout(this.retryTimer);
			this.retryTimer = null;
		}
		this.retryingKey = null;
	}

	private pickTarget():
		| { kind: "off" }
		| { kind: "legacy-remote"; cfg: Exclude<RemoteConfig, { mode: "off" }> }
		| { kind: "provider"; provider: TransportProviderContribution; key: string }
		| { kind: "local" } {
		if (!this.enabled) return { kind: "off" };
		if (
			this.legacyStartRemote &&
			this.legacyRemote &&
			this.legacyRemote.mode !== "off"
		) {
			return { kind: "legacy-remote", cfg: this.legacyRemote };
		}
		if (this.devRemote) {
			return { kind: "legacy-remote", cfg: this.devRemote };
		}
		const providers = this.kernel
			.getContributions(HTTP_TRANSPORT)
			.slice()
			.sort((a, b) => b.value.priority - a.value.priority);
		if (providers.length > 0) {
			const top = providers[0]!;
			return {
				kind: "provider",
				provider: top.value,
				key: `provider:${top.pluginId}:${top.value.id ?? top.value.priority}`,
			};
		}
		if (this.plugins.wantsHttp()) {
			return { kind: "local" };
		}
		return { kind: "off" };
	}

	reconcile(): Promise<void> {
		const next = this.chain.then(
			() => this.doReconcile(),
			() => this.doReconcile(),
		);
		this.chain = next;
		return next;
	}

	private async stopActive(): Promise<void> {
		const cur = this.activeTransport;
		if (!cur) return;
		this.activeTransport = null;
		try {
			await cur.started.close();
		} catch (e) {
			daemonLog(`app: close failed: ${(e as Error).message}`);
		}
	}

	private async doReconcile(): Promise<void> {
		if (this.stopped) return;
		const target = this.pickTarget();
		if (target.kind === "off") {
			this.clearRetry();
			this.attempt = 0;
			await this.stopActive();
			this.app = { state: "off" };
			return;
		}

		const desiredKey =
			target.kind === "local"
				? `local:${this.port}`
				: target.kind === "legacy-remote"
					? `legacy:${target.cfg.mode}:${target.cfg.port}`
					: target.key;

		const provider = target.kind === "provider" ? target.provider : undefined;
		if (
			this.activeTransport?.key === desiredKey &&
			this.activeTransport.provider === provider
		)
			return;
		if (this.retryTimer && this.retryingKey === desiredKey) return;

		this.clearRetry();
		await this.stopActive();
		if (this.failedKey !== desiredKey) {
			// The delay and start time of another transport do not apply here.
			this.failedKey = null;
			this.attempt = 0;
			if (this.app.state === "retrying") this.app = { state: "off" };
		}

		if (target.kind === "local") {
			await this.startLocal(desiredKey);
			return;
		}
		if (target.kind === "legacy-remote") {
			await this.startLegacyRemote(desiredKey, target.cfg);
			return;
		}
		await this.startProvider(desiredKey, target.provider);
	}

	private async startLocal(key: string): Promise<void> {
		this.app = { state: "starting", mode: "local" };
		const login = localOsLogin();
		const transport = new HttpTransport(this.service, {
			identity: new StaticIdentity(login, "localhost"),
			owner: login,
			hosts: ["127.0.0.1"],
			port: this.port,
			plugins: this.plugins,
		});
		transport.onWarn = (line) => daemonLog(`app: ${line}`);
		try {
			const bound = await transport.listen();
			if (this.stopped) {
				await transport.close();
				return;
			}
			this.attempt = 0;
			this.activeTransport = {
				key,
				mode: "local",
				started: {
					url: bound.url,
					hosts: ["127.0.0.1"],
					port: bound.port,
					close: () => transport.close(),
				},
				activeStreams: () => transport.hub.activeStreamCount,
			};
			this.app = {
				state: "serving",
				url: bound.url,
				hosts: ["127.0.0.1"],
				mode: "local",
			};
			daemonLog(`app (local) at ${bound.url}`);
		} catch (e) {
			await transport.close().catch(() => {});
			if (this.stopped) return;
			const error = (e as Error).message;
			this.app = { state: "error", error, mode: "local" };
			daemonLog(`app (local) not served: ${error}`);
		}
	}

	private async startLegacyRemote(
		key: string,
		cfg: Exclude<RemoteConfig, { mode: "off" }>,
	): Promise<void> {
		const isDev = cfg.mode === "dev";
		if (this.app.state !== "retrying") {
			this.app = { state: "starting", mode: isDev ? "local" : "remote" };
		}
		try {
			let started: StartedTransport;
			let activeStreams = () => 0;
			let hosts: string[];
			if (this.legacyStartRemote) {
				const remote = await this.legacyStartRemote(this.service, cfg, {
					onAddressesChanged: () => void this.restartActive(),
				});
				if (this.stopped) {
					await remote.close();
					return;
				}
				hosts = remote.hosts;
				const hub = remote.transport?.hub;
				if (hub) activeStreams = () => hub.activeStreamCount;
				started = {
					url: remote.transport.url,
					hosts: remote.hosts,
					port: remote.transport.port ?? cfg.port,
					close: () => remote.close(),
				};
			} else if (cfg.mode === "dev") {
				const transport = new HttpTransport(this.service, {
					identity: new StaticIdentity(cfg.login, "localhost"),
					owner: cfg.login,
					hosts: ["127.0.0.1"],
					port: cfg.port,
					plugins: this.plugins,
				});
				await transport.listen();
				if (this.stopped) {
					await transport.close();
					return;
				}
				daemonLog(`app (dev, ${cfg.login}) at ${transport.url}`);
				hosts = ["127.0.0.1"];
				activeStreams = () => transport.hub.activeStreamCount;
				started = {
					url: transport.url,
					hosts,
					port: transport.port,
					close: () => transport.close(),
				};
			} else {
				const { startRemote } = await import("./start.ts");
				const remote = await startRemote(this.service, cfg, {
					onAddressesChanged: () => void this.restartActive(),
					plugins: this.plugins,
				});
				if (this.stopped) {
					await remote.close();
					return;
				}
				hosts = remote.hosts;
				activeStreams = () => remote.transport.hub.activeStreamCount;
				started = {
					url: remote.transport.url,
					hosts,
					port: remote.transport.port,
					close: () => remote.close(),
				};
			}
			if (this.attempt > 0) {
				daemonLog(`app served after ${this.attempt} failed tries`);
			}
			this.attempt = 0;
			this.activeTransport = {
				key,
				mode: isDev ? "dev" : "remote",
				started,
				activeStreams,
			};
			this.app = {
				state: "serving",
				url: started.url,
				hosts,
				...(isDev ? { mode: "local" as const } : {}),
			};
		} catch (e) {
			if (this.stopped) return;
			await this.handleRemoteError(e, this.retryMs, key);
		}
	}

	private async startProvider(
		key: string,
		provider: TransportProviderContribution,
	): Promise<void> {
		if (this.app.state !== "retrying") {
			this.app = { state: "starting", mode: provider.mode };
		}
		try {
			let lastStreams = () => 0;
			const started = await provider.start({
				onAddressesChanged: () => void this.restartActive(),
				log: (line) => daemonLog(line),
				createHttp: async (opts) => {
					const transport = new HttpTransport(this.service, {
						identity: opts.identity as IdentityProvider,
						owner: opts.owner,
						...(opts.ownerId ? { ownerId: opts.ownerId } : {}),
						hosts: opts.hosts,
						port: opts.port,
						...(opts.tls ? { tls: opts.tls } : {}),
						...(opts.publicName ? { publicName: opts.publicName } : {}),
						...(opts.rpId ? { rpId: opts.rpId } : {}),
						plugins: this.plugins,
					});
					transport.onWarn = (line) => daemonLog(`app: ${line}`);
					await transport.listen();
					lastStreams = () => transport.hub.activeStreamCount;
					return {
						url: transport.url,
						hosts: opts.hosts,
						port: transport.port,
						close: () => transport.close(),
						reloadTls: () => transport.reloadTls(),
						get activeStreamCount() {
							return transport.hub.activeStreamCount;
						},
					};
				},
			});
			if (this.stopped) {
				await started.close();
				return;
			}
			if (this.attempt > 0) {
				daemonLog(`app served after ${this.attempt} failed tries`);
			}
			this.attempt = 0;
			this.activeTransport = {
				key,
				provider,
				mode: provider.mode,
				started,
				activeStreams: () => lastStreams(),
			};
			this.app = {
				state: "serving",
				url: started.url,
				hosts: started.hosts,
				...(provider.mode === "local" ? { mode: "local" as const } : {}),
			};
		} catch (e) {
			if (this.stopped) return;
			if (provider.mode === "local") {
				this.app = {
					state: "error",
					error: (e as Error).message,
					mode: "local",
				};
				daemonLog(`app (local) not served: ${(e as Error).message}`);
				return;
			}
			await this.handleRemoteError(e, provider.retryMs ?? this.retryMs, key);
		}
	}

	private async handleRemoteError(
		e: unknown,
		retryFn: (attempt: number) => number,
		key: string,
	) {
		const delay = retryFn(this.attempt);
		const error = (e as Error).message;
		const { TailscaleNotReady } = await import("./start.ts");
		if (this.stopped) return;
		const since = this.app.state === "retrying" ? this.app.since : Date.now();
		this.attempt++;
		this.app = {
			state: "retrying",
			error,
			tailscale: e instanceof TailscaleNotReady,
			attempt: this.attempt,
			since,
			retryAt: Date.now() + delay,
		};
		daemonLog(
			`app not served: ${error} (retrying in ${Math.round(delay / 1000)} s)`,
		);
		this.clearRetry();
		this.retryingKey = key;
		this.failedKey = key;
		this.retryTimer = setTimeout(() => {
			this.retryTimer = null;
			this.retryingKey = null;
			void this.reconcile();
		}, delay);
	}

	private restartActive(): Promise<void> {
		const next = this.chain.then(
			async () => {
				if (this.stopped || !this.activeTransport) return;
				daemonLog("app: addresses changed; listening again");
				await this.stopActive();
				this.app = { state: "starting", mode: "remote" };
				await this.doReconcile();
			},
			async () => {
				if (this.stopped) return;
				await this.doReconcile();
			},
		);
		this.chain = next;
		return next;
	}

	async close(): Promise<void> {
		this.stopped = true;
		this.clearRetry();
		this.unsubTransport?.();
		this.unsubTransport = null;
		await this.chain;
		await this.stopActive();
		this.plugins.closeAllStreams();
		this.app = { state: "off" };
	}
}
