import { dirname } from "node:path";
import { DaemonLock } from "./daemon-lock.ts";
import { poolConfigPath } from "./federation/config.ts";
import {
	type RemoteConfig,
	type RemoteMcpConfig,
	readSettingsAsync,
	remoteConfig,
	remoteMcpConfig,
} from "./net/config.ts";

export { DaemonLock };

import { daemonLog, flushLog } from "./log.ts";
import { checkedSocketPath, dbPath, ensureDir, socketPath } from "./paths.ts";
import { PulsarService, type ServiceOptions } from "./service/index.ts";
import { Store } from "./store.ts";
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
	return attempt < 6 ? 5_000 : Math.min(15_000 * 2 ** (attempt - 6), 300_000);
}

export class Daemon {
	readonly store: Store;
	readonly service: PulsarService;
	private readonly transport: SocketTransport;
	private remote: RemoteConfig;
	private readonly remoteGiven: boolean;
	private remoteMcp: RemoteMcpConfig;
	private readonly remoteMcpGiven: boolean;
	private remoteMcpServer:
		| import("./transport/remote-mcp.ts").RemoteMcpTransport
		| null = null;
	private http: RemoteApp | null = null;
	private httpStarting: Promise<void> | null = null;
	private readonly startRemoteFn: NonNullable<DaemonOptions["startRemote"]>;
	private readonly retryMs: (attempt: number) => number;
	private attempt = 0;
	private app: AppStatus = { state: "off" };
	private stopping: Promise<void> | null = null;
	private readonly lock: DaemonLock;
	private watch: ReturnType<typeof setInterval> | null = null;
	private started = false;
	onOrphan: () => void = () => {};
	private readonly serviceMode: boolean;
	private retryTimer: ReturnType<typeof setTimeout> | null = null;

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
				appServed: () => this.http !== null && !this.stopping,
				appStarting: () => this.appStarting(),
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
		this.serviceMode = opts.serviceMode ?? false;
		this.startRemoteFn =
			opts.startRemote ??
			(async (service, cfg, o) =>
				(await import("./transport/start.ts")).startRemote(service, cfg, o));
		this.retryMs = opts.appRetryMs ?? appRetryMs;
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
		if (this.remote.mode !== "off") this.serveApp();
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

	private appStarting(): boolean {
		return this.remote.mode !== "off" && !this.http && !this.stopping;
	}

	appStatus(): AppStatus {
		return this.app;
	}

	private serveApp(): void {
		if (this.stopping || this.remote.mode === "off") return;
		if (this.http || this.httpStarting) return;
		if (this.retryTimer) clearTimeout(this.retryTimer);
		this.retryTimer = null;
		this.httpStarting = this.tryServe().finally(() => {
			this.httpStarting = null;
		});
	}

	private async tryServe(): Promise<void> {
		const cfg = this.remote;
		if (cfg.mode === "off") return;
		if (this.app.state !== "retrying") this.app = { state: "starting" };
		try {
			const http = await this.startRemoteFn(this.service, cfg, {
				onAddressesChanged: (ips) => void this.listenAgain(ips),
			});
			if (this.stopping) {
				await http.close();
				return;
			}
			if (this.attempt > 0)
				daemonLog(`app served after ${this.attempt} failed tries`);
			this.http = http;
			this.attempt = 0;
			this.app = {
				state: "serving",
				url: http.transport.url,
				hosts: http.hosts,
			};
		} catch (e) {
			if (this.stopping) return;
			const delay = this.retryMs(this.attempt);
			const error = (e as Error).message;
			const { TailscaleNotReady } = await import("./transport/start.ts");
			if (this.stopping) return;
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
			this.retryTimer = setTimeout(() => {
				this.retryTimer = null;
				this.serveApp();
			}, delay);
		}
	}

	private async listenAgain(ips: string[]): Promise<void> {
		await Promise.resolve();
		const http = this.http;
		if (this.stopping || !http || this.httpStarting) return;
		daemonLog(
			`app: Tailscale addresses changed (${http.hosts.join(", ")} to ${ips.join(", ")}); listening again`,
		);
		this.http = null;
		this.app = { state: "starting" };
		this.httpStarting = http
			.close()
			.catch((e) => daemonLog(`app: close failed: ${(e as Error).message}`))
			.finally(() => {
				this.httpStarting = null;
				this.serveApp();
			});
	}

	stop(opts: { orphaned?: boolean } = {}): Promise<void> {
		this.stopping ??= Promise.resolve().then(() => this.shutdown(opts));
		return this.stopping;
	}

	private async shutdown(opts: { orphaned?: boolean }) {
		if (this.watch) clearInterval(this.watch);
		if (this.retryTimer) clearTimeout(this.retryTimer);
		this.service.stop();
		await this.httpStarting;
		await this.http?.close();
		this.http = null;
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
		if (this.remote.mode !== "off") return false;
		return this.service.idleTooLong(now);
	}

	live(): Agent[] {
		return this.service.registry.live();
	}
}
