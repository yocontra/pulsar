import { access, readFile, realpath, stat } from "node:fs/promises";
import type { Server } from "node:http";
import {
	createSecureServer,
	Http2ServerRequest,
	type ServerHttp2Session,
} from "node:http2";
import { createServer as createHttpsServer } from "node:https";
import type { Socket } from "node:net";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import {
	brotliCompress,
	brotliCompressSync,
	gzip,
	gzipSync,
	constants as zlibConstants,
} from "node:zlib";
import { createAdaptorServer } from "@hono/node-server";
import { type Context, Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { renderSVG } from "uqr";
import { z } from "zod";
import { clientErrorLine } from "../diagnostics/client-errors.ts";
import {
	CLIENT_ERROR_MAX_BYTES,
	parseClientError,
} from "../diagnostics/client-errors-schema.ts";
import { hostedRequest } from "../hosted/wire.ts";
import type { Feature, UserSessionInfo } from "../http/wire.ts";
import { daemonLog } from "../log.ts";
import {
	type Identity,
	type IdentityProvider,
	IdentityUnavailable,
	isLoopbackAddr,
	isTailscaleAddr,
	normalizeAddr,
} from "../net/identity.ts";
import { tailnetRpId } from "../net/tailnet.ts";
import { installRoot, retainedBuilds } from "../paths.ts";
import type { PluginHttpRegistry } from "../plugins/http-registry.ts";
import { fail } from "../rpc.ts";
import { principalLabel } from "../service/caller.ts";
import type { PulsarService, RelyingParty } from "../service/index.ts";
import { isOwner } from "../service/pool-members.ts";
import { defined } from "../service/util.ts";
import { decodeCursor, encodeCursor } from "../service/views.ts";
import { EventHub, type HubOptions } from "./events.ts";
import { installHttpMiddleware } from "./http-middleware.ts";
import {
	type Env,
	type FedHandler,
	jsonBody,
	LaunchBody,
	LimitSettingsBody,
	parse,
	Q,
	requireSession,
	SendBody,
	SubscriptionBody,
	USAGE_REFRESH_WAIT_MS,
	UsagePriceBody,
	type UserPrincipal,
	who,
} from "./http-schemas.ts";
import { registerAgentRoutes } from "./routes/agents.ts";
import { registerAuthPushRoutes } from "./routes/auth-push.ts";
import { registerCollabRoutes } from "./routes/collab.ts";
import { sensitiveRoutes } from "./routes/sensitive.ts";
import { registerSharedTeamRoutes } from "./routes/shared-team.ts";
import { negotiate, serveStatic } from "./static.ts";

export type { FedHandler };

export interface HttpOptions {
	identity: IdentityProvider;
	owner: string;
	ownerId?: string;
	hosts: string[];
	port: number;
	tls?: { cert: string; key: string };
	publicName?: string;
	rpId?: string;
	extraOrigins?: string[];
	webRoot?: string | null;
	plugins?: PluginHttpRegistry;
	hub?: HubOptions;
	pulsarNode?: (node: string) => boolean;
	testing?: {
		loopbackTls?: boolean;
		extraHosts?: string[];
		http1?: boolean;
	};
}

export function connectionOf(incoming: unknown): Socket | undefined {
	if (incoming instanceof Http2ServerRequest)
		return (
			(incoming.stream?.session?.socket as Socket | undefined) ?? undefined
		);
	return (incoming as { socket?: Socket } | undefined)?.socket;
}

export function checkBindAddress(host: string, tls: boolean) {
	const a = normalizeAddr(host);
	if (!a || a === "0.0.0.0" || a === "::")
		throw new Error(`refusing to bind ${host || "every interface"}`);
	if (tls ? !isTailscaleAddr(a) : !isLoopbackAddr(a))
		throw new Error(
			tls
				? `refusing to bind ${host}: not a Tailscale address`
				: `refusing to bind ${host}: plain HTTP is loopback only`,
		);
}

async function defaultWebRoot(): Promise<string | null> {
	for (const rel of ["./web/", "../../dist/web/"]) {
		const dir = fileURLToPath(new URL(rel, import.meta.url));
		try {
			await access(join(dir, "index.html"));
			return dir;
		} catch {}
	}
	return null;
}

export class HttpTransport {
	readonly app = new Hono<Env>();
	readonly hub: EventHub;
	private readonly service: PulsarService;
	private readonly opts: HttpOptions;
	private readonly plugins: PluginHttpRegistry | null;
	private servers: Server[] = [];
	fed: FedHandler | null = null;
	onWarn: (line: string) => void = () => {};
	private boundPort = 0;
	private allowedHosts = new Set<string>();
	private allowedOrigins = new Set<string>();
	private readonly webRoot: Promise<string | null>;
	private identities = new WeakMap<Socket, Promise<Identity | null>>();
	private conns = new Set<Socket>();
	private sessions = new Set<ServerHttp2Session>();

	constructor(service: PulsarService, opts: HttpOptions) {
		if (opts.hosts.length === 0) throw new Error("no address to bind");
		for (const h of opts.hosts)
			checkBindAddress(h, Boolean(opts.tls) && !opts.testing?.loopbackTls);
		if (opts.tls && !opts.publicName)
			throw new Error("TLS needs the node's MagicDNS name");
		this.service = service;
		this.opts = opts;
		this.plugins = opts.plugins ?? null;
		this.webRoot =
			opts.webRoot === undefined
				? opts.plugins
					? Promise.resolve(null)
					: defaultWebRoot()
				: Promise.resolve(opts.webRoot);
		this.hub = new EventHub(service, opts.hub);
		this.routes();
	}

	get port() {
		return this.boundPort;
	}

	private isPulsarNode(node: string): boolean {
		if (this.opts.pulsarNode) return this.opts.pulsarNode(node);
		if (!this.opts.tls) return true;
		const n = node.toLowerCase().split(".")[0]!;
		if (n === this.service.machine.toLowerCase()) return true;
		return (
			this.service.registry.pool
				?.machines()
				.some((m) => m.name.toLowerCase() === n) ?? false
		);
	}

	get url(): string {
		return this.opts.tls
			? `https://${this.opts.publicName}${this.boundPort === 443 ? "" : `:${this.boundPort}`}/`
			: `http://127.0.0.1:${this.boundPort}/`;
	}

	get origins(): string[] {
		return [...this.allowedOrigins];
	}

	async listen() {
		const fetch = this.app.fetch;
		let port = this.opts.port;
		for (const [i, host] of this.opts.hosts.entries()) {
			const server = (
				this.opts.tls && this.opts.testing?.http1
					? createAdaptorServer({
							fetch,
							createServer: createHttpsServer,
							serverOptions: await this.tlsFiles(),
						})
					: this.opts.tls
						? createAdaptorServer({
								fetch,
								createServer: createSecureServer,
								serverOptions: { ...(await this.tlsFiles()), allowHTTP1: true },
							})
						: createAdaptorServer({ fetch })
			) as Server;
			if (this.opts.tls)
				server.on("secureConnection", (s: Socket) => {
					s.setKeepAlive(true, 15_000);
					this.conns.add(s);
					s.once("close", () => this.conns.delete(s));
				});
			else
				server.on("connection", (s: Socket) => {
					this.conns.add(s);
					s.once("close", () => this.conns.delete(s));
				});
			server.requestTimeout = 0;
			if (this.opts.tls && !this.opts.testing?.http1) {
				server.on("session", (session: ServerHttp2Session) => {
					this.sessions.add(session);
					session.once("close", () => this.sessions.delete(session));
				});
				server.on("sessionError", (e: NodeJS.ErrnoException) => {
					if (
						e.code === "ECONNRESET" ||
						e.code === "EPIPE" ||
						e.code === "ERR_HTTP2_SESSION_ERROR"
					)
						return;
					this.onWarn(`http2 session error: ${e.message}`);
				});
			}
			try {
				await new Promise<void>((resolveListen, reject) => {
					server.once("error", reject);
					server.listen(port, host, () => {
						server.off("error", reject);
						resolveListen();
					});
				});
			} catch (e) {
				if (i === 0) {
					await this.close();
					throw e;
				}
				this.onWarn(`could not bind ${host}: ${(e as Error).message}`);
				continue;
			}
			server.on("error", (e) => {
				this.onWarn(`http server error: ${(e as Error).message}`);
			});
			port = (server.address() as { port: number }).port;
			this.servers.push(server);
		}
		this.boundPort = port;
		this.computeOrigins();
		this.hub.start();
		return { port, url: this.url };
	}

	private async tlsFiles() {
		const tls = this.opts.tls!;
		const [cert, key] = await Promise.all([
			readFile(tls.cert),
			readFile(tls.key),
		]);
		return { cert, key };
	}

	async reloadTls() {
		if (!this.opts.tls) return;
		const ctx = await this.tlsFiles();
		for (const s of this.servers)
			(s as unknown as { setSecureContext(o: object): void }).setSecureContext(
				ctx,
			);
	}

	private closeSensitive?: () => void;
	async close() {
		this.closeSensitive?.();
		this.plugins?.closeAllStreams();
		this.hub.stop();
		for (const sess of this.sessions) {
			try {
				if (!sess.closed && !sess.destroyed) sess.close();
			} catch {}
		}
		await Promise.all(
			this.servers.map(
				(s) =>
					new Promise<void>((done) => {
						s.close(() => done());
						(s as { closeAllConnections?: () => void }).closeAllConnections?.();
						for (const sess of this.sessions) {
							try {
								if (!sess.destroyed) sess.destroy();
							} catch {}
						}
						for (const c of this.conns) c.destroy();
					}),
			),
		);
		this.sessions.clear();
		this.servers = [];
	}

	private computeOrigins() {
		const port = this.boundPort;
		const hosts: string[] = [];
		if (this.opts.tls) {
			const name = this.opts.publicName!.toLowerCase();
			hosts.push(`${name}:${port}`);
			if (port === 443) hosts.push(name);
		} else {
			hosts.push(`127.0.0.1:${port}`, `localhost:${port}`);
		}
		hosts.push(...(this.opts.testing?.extraHosts ?? []));
		const scheme = this.opts.tls ? "https" : "http";
		this.allowedOrigins.clear();
		for (const h of hosts) this.allowedOrigins.add(`${scheme}://${h}`);
		for (const o of this.opts.extraOrigins ?? []) this.allowedOrigins.add(o);
		this.allowedHosts.clear();
		for (const h of hosts) this.allowedHosts.add(h);
	}

	relyingParty(): RelyingParty {
		return {
			rpId: this.opts.tls
				? (this.opts.rpId ?? tailnetRpId(this.opts.publicName!))
				: "localhost",
			origins: this.origins,
			node: this.service.machine,
		};
	}

	private identify(c: Context<Env>): Promise<Identity | null> {
		const socket = connectionOf(c.env?.incoming);
		if (!socket?.remoteAddress || !socket.remotePort)
			return Promise.resolve(null);
		let found = this.identities.get(socket);
		if (!found) {
			const addr = socket.remoteAddress;
			const provider = this.opts.identity;
			const lookup = provider
				.identify(addr, socket.remotePort)
				.catch((e) => {
					if (e instanceof IdentityUnavailable) throw e;
					return null;
				})
				.then(
					(id) => {
						const keep = !!id && (provider.confirmed?.(addr) ?? true);
						const team =
							id?.sharedOperator &&
							!isOwner(id, this.opts.owner, this.opts.ownerId ?? null);
						if ((!keep || team) && this.identities.get(socket) === lookup)
							this.identities.delete(socket);
						return team && !keep ? null : id;
					},
					(e) => {
						if (this.identities.get(socket) === lookup)
							this.identities.delete(socket);
						throw e;
					},
				);
			found = lookup;
			this.identities.set(socket, found);
		}
		return found;
	}

	private routes() {
		const app = this.app;
		const sharingOwner = JSON.stringify([
			this.opts.rpId ?? this.opts.publicName ?? "local",
			this.opts.ownerId ?? this.opts.owner,
		]);
		installHttpMiddleware({
			app,
			service: this.service,
			owner: this.opts.owner,
			ownerId: this.opts.ownerId ?? null,
			sharingOwner,
			allowedHosts: this.allowedHosts,
			allowedOrigins: this.allowedOrigins,
			identify: (c) => this.identify(c),
			getFed: () => this.plugins?.getFed() ?? this.fed,
			pluginAllowTeam: (path) => {
				if (!this.plugins) return false;
				const apiMatch = /^\/api\/plugins\/([a-z][a-z0-9-]{0,63})(?:\/|$)/.exec(
					path,
				);
				if (apiMatch) {
					return (
						this.plugins.getApi(apiMatch[1]!)?.contribution.allowTeam === true
					);
				}
				const uiMatch = /^\/p\/([a-z][a-z0-9-]{0,63})(?:\/|$)/.exec(path);
				if (uiMatch) {
					return (
						this.plugins.getUi(uiMatch[1]!)?.contribution.allowTeam === true
					);
				}
				return false;
			},
			pluginMaxBodyBytes: (path) => {
				if (!this.plugins) return undefined;
				const apiMatch = /^\/api\/plugins\/([a-z][a-z0-9-]{0,63})(?:\/|$)/.exec(
					path,
				);
				if (!apiMatch) return undefined;
				return this.plugins.getApi(apiMatch[1]!)?.contribution.maxBodyBytes;
			},
			onWarn: (line) => this.onWarn(line),
		});

		const api = new Hono<Env>();
		api.use("*", compressJson);
		const svc = this.service.app;
		const sessionDevice = (me: UserPrincipal) => ({
			node: me.node,
			nodeId: me.nodeId,
			pulsarNode: this.isPulsarNode(me.node),
		});
		const auditSessionStart = (
			me: UserPrincipal,
			session: UserSessionInfo,
			label: string,
		) =>
			this.service.store.audit({
				principal: principalLabel(me),
				op: "session.start",
				target: session.id,
				detail: `${label} · until ${new Date(session.expiresAt).toISOString()}`,
				ok: true,
			});

		const { teamLive, target } = registerSharedTeamRoutes({
			api,
			service: this.service,
			sharingOwner,
			relyingParty: () => this.relyingParty(),
		});
		this.closeSensitive = sensitiveRoutes(api, this.service, sharingOwner);
		const routeCtx = {
			api,
			service: this.service,
			hub: this.hub,
			relyingParty: () => this.relyingParty(),
			sessionDevice,
			auditSessionStart,
			resolveAgentId: (id: string) =>
				id.startsWith("shared:") ? target(id).agent.id : id,
		};
		const SHARED_FEATURES: Feature[] = [
			"tree",
			"facets",
			"send",
			"transcripts",
			"approvals",
			"stop",
		];
		const buildHello = async (c: Context<Env>) => {
			const hello = svc.hello(who(c));
			return {
				...(c.get("teamIdentity")
					? {
							version: hello.version,
							machine: hello.machine,
							machineId: hello.machineId,
							fedProtocol: hello.fedProtocol,
							you: hello.you,
							features: SHARED_FEATURES,
							workers: [this.service.machine],
							machines: 1,
							agents: teamLive().length,
							firstRun: false,
							sharedAccess: true,
						}
					: hello),
				webBuild: await this.webBuild(),
				appUrl: this.url,
				session: c.get("session"),
				persistSession: !this.isPulsarNode(who(c).node),
				canSession: this.service.passkeys.has(
					who(c).login,
					this.relyingParty(),
				),
			};
		};
		api.get("/hello", async (c) => c.json(await buildHello(c)));
		api.get("/bootstrap", async (c) => {
			const q = parse(Q.tree, c.req.query());
			const me = who(c);
			return c.json({
				hello: await buildHello(c),
				tree: svc.tree(me, q),
				attention: svc.attention(me),
				recent: svc.recent(me, 10),
			});
		});
		const getQ = <T>(
			path: string,
			schema: z.ZodType<T>,
			fn: (q: T, c: Context<Env>) => unknown,
		) =>
			api.get(path, async (c) =>
				c.json(await fn(parse(schema, c.req.query()), c)),
			);
		getQ("/tree", Q.tree, (q, c) => svc.tree(who(c), q));
		getQ("/tree/:nodeId/children", Q.children, (q, c) =>
			svc.children(who(c), c.req.param("nodeId")!, q),
		);
		getQ(
			"/project-overlaps",
			z
				.object({
					project: z.string().min(1).max(512),
					machine: z.string().max(256).optional(),
				})
				.strict(),
			(q, c) => {
				this.service.authorize(who(c), "transcript.read");
				return this.service.ask.overlaps(q.project, q.machine, who(c));
			},
		);
		api.get("/catch-up", async (c) => {
			const me = who(c);
			const service = this.service;
			const requests = svc.attention(me).items;
			void service.catchUp
				.seed(
					[
						...service.registry.live(),
						...service.registry.observedSubagents(),
						...(service.registry.pool?.observedSubagents?.() ?? []),
						...service.registry
							.discoveredSubagents()
							.filter((a) => a.status !== "gone"),
						...service.registry
							.remoteAgents(true)
							.filter((a) => a.status !== "gone"),
					],
					service.transcripts,
					me,
				)
				.catch(() => {});
			return c.json({
				items: service.catchUp.list(me.login),
				requests,
				loading: service.catchUp.loading,
				coverage: service.catchUp.coverage,
			});
		});
		api.get("/catch-up/turn", async (c) => {
			const me = who(c);
			const { id, at } = parse(
				z.object({
					id: z.string().min(1).max(1024),
					at: z
						.string()
						.regex(/^\d+$/)
						.transform(Number)
						.pipe(z.number().int()),
				}),
				c.req.query(),
			);
			this.service.authorize(me, "transcript.read", id);
			const result = await this.service.catchUp.review(
				id,
				at,
				this.service.transcripts,
				me,
				c.req.raw.signal,
			);
			if (!result) fail("not_found", "no such result");
			return c.json(result);
		});
		api.post("/catch-up/read", async (c) => {
			const me = who(c);
			this.service.authorize(me, "attention");
			const { id, at, all } = parse(
				z
					.object({
						id: z.string().min(1).max(1024),
						at: z.number().int().nonnegative(),
						all: z.boolean().optional(),
					})
					.strict(),
				await jsonBody(c),
			);
			return c.json({
				ok: true,
				...this.service.catchUp.readTo(me.login, id, at, all),
			});
		});
		api.post("/catch-up/unread", async (c) => {
			const me = who(c);
			this.service.authorize(me, "attention");
			const { items } = parse(
				z
					.object({
						items: z
							.array(
								z
									.object({
										id: z.string().min(1).max(1024),
										at: z.number().int().nonnegative(),
										prev: z.number().int().nonnegative().nullable(),
										shown: z.number().int().nonnegative().optional(),
									})
									.strict(),
							)
							.min(1)
							.max(5000),
					})
					.strict(),
				await jsonBody(c),
			);
			return c.json({
				ok: true,
				restored: this.service.catchUp.unread(me.login, items),
			});
		});
		api.get("/attention", (c) => c.json(svc.attention(who(c))));
		api.get("/tasks", (c) => c.json(svc.tasks(who(c))));
		getQ("/sessions/saved", Q.saved, ({ q, scope }, c) =>
			svc.searchSavedSessions(who(c), q, scope),
		);
		getQ("/recent", Q.recent, (q, c) => svc.recent(who(c), q.limit));
		getQ("/agents", Q.agents, (q, c) => svc.agents(who(c), q));
		getQ("/facets", Q.facets, (q, c) => svc.facets(who(c), q));
		getQ("/search", Q.search, (q, c) => svc.search(who(c), q.q));
		api.get("/search/messages", async (c) => {
			const q = parse(Q.searchMessages, c.req.query());
			this.service.authorize(who(c), "transcript.read", q.agent);
			if (q.saved) {
				if (q.agent)
					fail("bad_request", "Search saved messages or one conversation");
				return c.json(
					await this.service.messages.savedAcrossPool(
						q.q,
						who(c),
						q.limit,
						c.req.raw.signal,
						q.cursor,
					),
				);
			}
			return c.json(
				await this.service.messages.search(q.q, who(c), {
					limit: q.limit,
					...defined({ agent: q.agent, cursor: q.cursor }),
				}),
			);
		});
		api.post("/send", async (c) => {
			const body = parse(SendBody, await jsonBody(c));
			if (
				!body.dryRun &&
				/^Bearer\s+\S+$/i.test(c.req.header("authorization") ?? "") &&
				!c.get("session")
			)
				requireSession(c);
			return c.json(await svc.send(who(c), body));
		});
		api.get("/hosted", async (c) =>
			c.json(
				await this.service.hostedTasks(who(c), c.req.query("refresh") === "1"),
			),
		);
		api.get("/hosted/:provider/tasks/:id", async (c) => {
			c.header("Cache-Control", "no-store");
			return c.json(
				await this.service.hostedTask(
					who(c),
					c.req.param("provider"),
					c.req.param("id"),
					c.req.query("machine"),
				),
			);
		});
		api.get("/hosted/:provider/older", async (c) => {
			c.header("Cache-Control", "no-store");
			return c.json(
				await this.service.olderHostedTasks(who(c), {
					provider: c.req.param("provider"),
					machine: c.req.query("machine"),
					cursor: c.req.query("cursor"),
				}),
			);
		});
		api.post("/hosted", async (c) => {
			const body = parse(LaunchBody, await jsonBody(c));
			parse(hostedRequest, body.params);
			return c.json(
				await this.service.acting.run(
					who(c),
					"hosted.write",
					{ machine: body.machine ?? null },
					body.params,
					body.assertion,
				),
			);
		});
		api.get("/usage", async (c) => {
			const q = parse(Q.usage, c.req.query());
			this.service.authorize(who(c), "usage");
			if (q.refresh === "1") {
				const scan = this.service.usage.scanner.scan();
				let timer: ReturnType<typeof setTimeout> | undefined;
				await Promise.race([
					scan.catch(() => {}),
					new Promise((r) => {
						timer = setTimeout(r, USAGE_REFRESH_WAIT_MS);
					}),
				]);
				clearTimeout(timer);
			}
			return c.json(await this.service.usageReport(q.period, q.tz, who(c)));
		});
		api.get("/agents/:id/usage", async (c) =>
			c.json(await this.service.agentUsage(c.req.param("id"), who(c))),
		);
		api.put("/usage/prices", async (c) => {
			this.service.authorize(who(c), "usage");
			const body = parse(UsagePriceBody, await jsonBody(c));
			return c.json({
				prices: this.service.usage.setPrice(body.model, body.price),
			});
		});
		api.post(
			"/client-errors",
			bodyLimit({
				maxSize: CLIENT_ERROR_MAX_BYTES,
				onError: (c) =>
					c.json(
						{ error: { code: "too_large", message: "the report is too big" } },
						413,
					),
			}),
			async (c) => {
				const report = parseClientError(await c.req.text());
				if (!report) fail("bad_request", "not a load report");
				if (!this.service.clientErrors.add(report))
					fail("rate_limited", "too many load reports");
				daemonLog(clientErrorLine(report));
				return c.body(null, 204);
			},
		);
		api.get("/diagnostics", (c) =>
			c.json(this.service.diagnosticsList(who(c))),
		);
		api.get("/diagnostics/:machine", async (c) => {
			const q = parse(Q.diagnostics, c.req.query());
			const machine = c.req.param("machine");
			if (machine.length > 200) fail("bad_request", "machine");
			return c.json(
				await this.service.machineDiagnostics(
					who(c),
					machine,
					q.refresh === "1",
				),
			);
		});
		api.get("/usage/limits", (c) => {
			this.service.authorize(who(c), "usage");
			return c.json(this.service.usage.limitsView(this.service.machineId));
		});
		api.put("/usage/limits", async (c) => {
			this.service.authorize(who(c), "usage");
			const body = parse(LimitSettingsBody, await jsonBody(c));
			this.service.usage.limits.setSettings(body);
			return c.json(this.service.usage.limitsView(this.service.machineId));
		});
		api.get("/messages/:id/receipts", (c) => {
			const q = parse(Q.receipts, c.req.query());
			const offset = decodeCursor(q.cursor);
			const r = svc.receipts(who(c), c.req.param("id"), {
				...defined({ state: q.state }),
				offset,
				limit: q.limit,
			});
			const next = offset + r.items.length;
			return c.json({
				...r,
				nextCursor: next < r.total ? encodeCursor(next) : null,
			});
		});
		api.get("/qr", (c) =>
			c.body(renderSVG(this.url, { border: 2 }), 200, {
				"Content-Type": "image/svg+xml; charset=utf-8",
			}),
		);
		api.get("/events", (c) => {
			this.service.authorize(who(c), "subscribe");
			const body = this.hub.open(
				who(c).login,
				c.req.header("last-event-id") ?? null,
				c.req.raw.signal,
			);
			return new Response(body, {
				headers: {
					"Content-Type": "text/event-stream; charset=utf-8",
					"X-Accel-Buffering": "no",
				},
			});
		});
		api.put("/subscriptions/:streamId", async (c) => {
			this.service.authorize(who(c), "subscribe");
			const sub = parse(SubscriptionBody, await jsonBody(c));
			const ok = this.hub.setSubscription(
				c.req.param("streamId"),
				who(c).login,
				sub,
				{ opened: true },
			);
			if (!ok && c.req.query("ifOpen") !== "1")
				fail("not_found", "no such stream; open /events again");
			return c.json({ ok });
		});
		registerAuthPushRoutes(routeCtx);
		registerAgentRoutes(routeCtx);
		registerCollabRoutes(routeCtx);
		api.get("/plugins", (c) =>
			c.json(
				this.plugins ? this.plugins.listPublic() : { rootUi: null, items: [] },
			),
		);
		app.route("/api/v1", api);

		// Dynamic plugin API & SSE routes (mounted before `/api/*` 404).
		app.get("/api/plugins/:id/events", (c) => {
			if (!this.plugins)
				return c.json(
					{ error: { code: "not_found", message: "no such plugin" } },
					404,
				);
			const id = c.req.param("id");
			if (!this.plugins.getApi(id) && !this.plugins.getUi(id))
				return c.json(
					{ error: { code: "not_found", message: `no plugin "${id}"` } },
					404,
				);
			const body = this.plugins.openSse(id, c.req.raw.signal);
			return new Response(body, {
				headers: {
					"Content-Type": "text/event-stream; charset=utf-8",
					"X-Accel-Buffering": "no",
					"Cache-Control": "no-store",
				},
			});
		});
		const handlePluginApi = async (c: Context<Env>) => {
			if (!this.plugins)
				return c.json(
					{ error: { code: "not_found", message: "no such endpoint" } },
					404,
				);
			const id = c.req.param("id")!;
			const entry = this.plugins.getApi(id);
			if (!entry)
				return c.json(
					{ error: { code: "not_found", message: `no plugin API "${id}"` } },
					404,
				);
			const prefix = `/api/plugins/${id}`;
			const rawPath = c.req.path;
			const relPath = rawPath.startsWith(prefix)
				? rawPath.slice(prefix.length) || "/"
				: "/";
			const url = new URL(c.req.url);
			const strippedUrl = new URL(relPath + url.search, url.origin);
			const method = c.req.method;
			const reqInit: RequestInit = {
				method,
				headers: c.req.raw.headers,
				signal: c.req.raw.signal,
			};
			if (method !== "GET" && method !== "HEAD") {
				reqInit.body = await c.req.arrayBuffer();
			}
			const pluginReq = new Request(strippedUrl.toString(), reqInit);
			const session = c.get("session");
			const res = await entry.contribution.fetch(pluginReq, {
				pluginId: entry.pluginId,
				principal: who(c),
				session: session
					? { id: session.id, expiresAt: session.expiresAt }
					: null,
				path: relPath,
				params: {},
			});
			// Preserve explicit Cache-Control headers set by plugin asset routes.
			const cc = res.headers.get("Cache-Control");
			if (cc) c.set("cacheControl", cc);
			return res;
		};
		app.all("/api/plugins/:id", handlePluginApi);
		app.all("/api/plugins/:id/*", handlePluginApi);

		app.all("/api/*", (c) =>
			c.json(
				{ error: { code: "not_found", message: "no such endpoint" } },
				404,
			),
		);

		// Plugin UI mounts (`/p/<id>/...`).
		app.get("/p/:id", (c) => c.redirect(`/p/${c.req.param("id")}/`, 302));
		app.get("/p/:id/*", (c) => this.pluginStaticFile(c));

		// Self-unregistering SW when a non-`web` UI owns `/` without its own `/sw.js`.
		app.get("/sw.js", async (c) => {
			if (this.plugins) {
				const root = this.plugins.resolveRootUi();
				if (root && root.pluginId !== "web") {
					try {
						const own = await stat(join(root.contribution.dir, "sw.js"));
						if (own.isFile()) return this.serveUiEntry(c, root, "/sw.js");
					} catch {}
					return c.body(
						`self.addEventListener("install",()=>self.skipWaiting());self.addEventListener("activate",(e)=>{e.waitUntil((async()=>{const ks=await caches.keys();await Promise.all(ks.map((k)=>caches.delete(k)));await self.registration.unregister();})());});\n`,
						200,
						{
							"Content-Type": "text/javascript; charset=utf-8",
							"Cache-Control": "no-store",
						},
					);
				}
			}
			return this.staticFile(c);
		});

		app.get("*", (c) => this.staticFile(c));
	}

	private builtApp: { mtime: number; build: string | undefined } | null = null;

	private async webBuild(): Promise<string | undefined> {
		if (this.plugins) {
			const rootUi = this.plugins.resolveRootUi() ?? this.plugins.getUi("web");
			if (rootUi?.contribution.webBuild) {
				return rootUi.contribution.webBuild();
			}
		}
		const root = await this.webRoot;
		if (!root) return undefined;
		const file = join(root, "index.html");
		try {
			const mtime = (await stat(file)).mtimeMs;
			if (this.builtApp?.mtime !== mtime) {
				const html = await readFile(file, "utf8");
				const build = /<meta name="pulsar-build" content="([0-9a-f]+)">/.exec(
					html,
				)?.[1];
				this.builtApp = { mtime, build };
			}
			return this.builtApp.build;
		} catch {
			return undefined;
		}
	}

	private olderApps: { at: number; roots: Promise<string[]> } | null = null;

	private olderWebRoots(root: string): Promise<string[]> {
		const now = Date.now();
		if (this.olderApps && now - this.olderApps.at < 30_000)
			return this.olderApps.roots;
		const roots = (async () => {
			try {
				const own = await realpath(root);
				const install = await realpath(installRoot());
				const version = dirname(dirname(own));
				if (dirname(version) !== install) return [];
				const self = version.slice(install.length + 1);
				return (await retainedBuilds(install))
					.filter((v) => v !== self)
					.map((v) => join(install, v, "dist", "web"));
			} catch {
				return [];
			}
		})();
		this.olderApps = { at: now, roots };
		return roots;
	}

	private async pluginStaticFile(c: Context<Env>) {
		if (!this.plugins) return c.text("plugin UI not found", 404);
		const id = c.req.param("id")!;
		const entry = this.plugins.getUi(id);
		if (!entry) return c.text(`plugin UI "${id}" not found`, 404);
		const prefix = `/p/${id}`;
		const relPath = c.req.path.slice(prefix.length) || "/";
		return this.serveUiEntry(c, entry, relPath);
	}

	private async serveUiEntry(
		c: Context<Env>,
		entry: import("../plugins/http-registry.ts").PluginUiEntry,
		relPath: string,
	) {
		c.set("csp", entry.csp);
		c.set("frameOptions", "SAMEORIGIN");
		const ui = entry.contribution;
		const previous =
			ui.olderDirs && relPath.startsWith("/_app/") ? await ui.olderDirs() : [];
		const r = await serveStatic(
			ui.dir,
			relPath,
			{
				acceptEncoding: c.req.header("accept-encoding"),
				ifNoneMatch: c.req.header("if-none-match"),
				accept: c.req.header("accept"),
				range: c.req.header("range"),
				spa: ui.spa ?? true,
				immutablePrefixes: ui.immutablePrefixes,
			},
			previous,
		);
		if (r.body === null) return c.body(null, 304, r.headers);
		return c.body(r.body, r.status as 200, r.headers);
	}

	private async staticFile(c: Context<Env>) {
		if (this.plugins) {
			// Keep shared-session teammates on built-in `web` even if another plugin owns `/`.
			const isTeam = c.get("teamIdentity");
			const entry = isTeam
				? this.plugins.getUi("web")
				: this.plugins.resolveRootUi();
			if (entry) return this.serveUiEntry(c, entry, c.req.path);
			const fallbackRoot = await this.webRoot;
			if (!fallbackRoot)
				return c.text("no root UI plugin is enabled on this node", 404);
		}
		const root = await this.webRoot;
		if (!root) return c.text("the Pulsar app is not built on this node", 404);
		const path = c.req.path;
		const r = await serveStatic(
			root,
			path,
			{
				acceptEncoding: c.req.header("accept-encoding"),
				ifNoneMatch: c.req.header("if-none-match"),
				accept: c.req.header("accept"),
				range: c.req.header("range"),
			},
			path.startsWith("/_app/") ? await this.olderWebRoots(root) : [],
		);
		if (r.body === null) return c.body(null, 304, r.headers);
		return c.body(r.body, r.status as 200, r.headers);
	}
}

const br = promisify(brotliCompress);
const gz = promisify(gzip);

async function compressJson(c: Context, next: () => Promise<void>) {
	await next();
	const res = c.res;
	if (
		!res.body ||
		res.headers.has("content-encoding") ||
		!(res.headers.get("content-type") ?? "").startsWith("application/json")
	)
		return;
	const enc = negotiate(c.req.header("accept-encoding"), ["br", "gzip"]);
	if (!enc) return;
	const raw = Buffer.from(await res.arrayBuffer());
	const headers = new Headers(res.headers);
	headers.append("vary", "Accept-Encoding");
	if (raw.length < 1024) {
		c.res = new Response(raw, { status: res.status, headers });
		return;
	}
	const brOpts = {
		params: {
			[zlibConstants.BROTLI_PARAM_QUALITY]: 1,
			[zlibConstants.BROTLI_PARAM_SIZE_HINT]: raw.length,
		},
	};
	const sync = raw.length <= 64 * 1024;
	const body =
		enc === "br"
			? sync
				? brotliCompressSync(raw, brOpts)
				: await br(raw, brOpts)
			: sync
				? gzipSync(raw, { level: 1 })
				: await gz(raw, { level: 2 });
	headers.set("content-encoding", enc);
	headers.delete("content-length");
	c.res = new Response(body, { status: res.status, headers });
}
