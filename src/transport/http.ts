import { access, readFile, realpath, stat } from "node:fs/promises";
import type { Server } from "node:http";
import { createSecureServer, Http2ServerRequest } from "node:http2";
import { createServer as createHttpsServer } from "node:https";
import type { Socket } from "node:net";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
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
import { isOwner } from "../federation/members.ts";
import { tailnetRpId } from "../federation/tailnet.ts";
import { hostedRequest } from "../hosted/wire.ts";
import { compressJson } from "../http/compress.ts";
import { EventHub, type HubOptions } from "../http/events.ts";
import {
	type Identity,
	type IdentityProvider,
	IdentityUnavailable,
	isLoopbackAddr,
	isTailscaleAddr,
	normalizeAddr,
} from "../http/identity.ts";
import type { Feature, UserSessionInfo } from "../http/wire.ts";
import { daemonLog } from "../log.ts";
import { installRoot, retainedBuilds } from "../paths.ts";
import { RpcError } from "../rpc.ts";
import { principalLabel } from "../service/caller.ts";
import type { PulsarService, RelyingParty } from "../service/index.ts";
import { decodeCursor, encodeCursor } from "../service/views.ts";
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
import { registerSharedTeamRoutes } from "./routes/shared-team.ts";
import { serveStatic } from "./static.ts";

export type { FedHandler };

/**
 * The app's HTTP transport: REST under `/api/v1`, live updates by SSE, and
 * the static app from `dist/web/`. Every request is the pool owner or is
 * refused:
 *
 * 1. Host must be one of this node's app hosts (blocks DNS rebinding), an
 *    `Origin`, when sent, one of the allowed origins, and a browser's
 *    `Sec-Fetch-Site` never `cross-site`.
 * 2. Identity comes from the TCP connection only: the IdentityProvider
 *    (`tailscale whois` on the remote address and port) names the login and
 *    node. A login other than the pool owner's is refused. No header can
 *    claim an identity.
 * 3. API calls carry `X-Pulsar: 1` (a page on another site cannot add it
 *    without a CORS preflight, which only allowed origins pass). Exceptions:
 *    `GET /api/v1/hello` (identity only), and `GET /events` and `GET /qr` from
 *    a same-origin browser context (`Sec-Fetch-Site: same-origin`, which
 *    pages cannot forge), so a native EventSource or `<img>` works.
 *
 * Plus strict CORS (allowed origins echoed, no wildcard, no credentials),
 * `Cache-Control: no-store` on the API, and CSP/nosniff/referrer headers on
 * everything. The daemon binds loopback (dev) or its Tailscale addresses
 * (TLS); never 0.0.0.0.
 */
export interface HttpOptions {
	identity: IdentityProvider;
	/** The pool owner's login; every other login is refused. */
	owner: string;
	/** The owner's user id, when known: a caller must have it too. */
	ownerId?: string;
	/** Addresses to bind: loopback in dev, this node's Tailscale IPs with TLS. */
	hosts: string[];
	/** 0 picks a free port (tests). */
	port: number;
	/** Certificate and key files (`tailscale cert`'s or the operator's own); without them, loopback only. */
	tls?: { cert: string; key: string };
	/** This node's MagicDNS name: the app's origin with TLS. */
	publicName?: string;
	/** The WebAuthn RP id with TLS; the tailnet's MagicDNS suffix by default. */
	rpId?: string;
	/** More allowed origins (other pool nodes, later). */
	extraOrigins?: string[];
	/** Where the built app lives; null for none. Defaults to `dist/web/`. */
	webRoot?: string | null;
	hub?: HubOptions;
	/**
	 * Whether a device runs pulsar (tests). By default: this node or a linked
	 * pool machine, and every loopback caller in development (no TLS).
	 */
	pulsarNode?: (node: string) => boolean;
	/**
	 * Tests and benchmarks only: TLS on loopback (with a test certificate)
	 * and more accepted Host values (a latency proxy's port).
	 */
	testing?: {
		loopbackTls?: boolean;
		extraHosts?: string[];
		/** HTTP/1.1 only over TLS (the benchmark's baseline). */
		http1?: boolean;
	};
}

/**
 * The connection a request came on: for HTTP/2 the session's TLS socket
 * (every stream of a connection shares it), else the request's socket.
 */
export function connectionOf(incoming: unknown): Socket | undefined {
	if (incoming instanceof Http2ServerRequest)
		return (incoming.stream.session?.socket as Socket | undefined) ?? undefined;
	return (incoming as { socket?: Socket } | undefined)?.socket;
}

/** Refuses any bind address that is not loopback or (with TLS) a Tailscale address. */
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
	private servers: Server[] = [];
	/** Federation (`/fed/v1`), once this node joins a pool. */
	fed: FedHandler | null = null;
	/** Where non-fatal problems go (the daemon log). */
	onWarn: (line: string) => void = () => {};
	private boundPort = 0;
	private allowedHosts = new Set<string>();
	private allowedOrigins = new Set<string>();
	private readonly webRoot: Promise<string | null>;
	/** One identity lookup per connection. */
	private identities = new WeakMap<Socket, Promise<Identity | null>>();
	/** Open TLS connections (HTTP/2 sessions and HTTP/1.1), destroyed on close. */
	private conns = new Set<Socket>();

	constructor(service: PulsarService, opts: HttpOptions) {
		if (opts.hosts.length === 0) throw new Error("no address to bind");
		for (const h of opts.hosts)
			checkBindAddress(h, Boolean(opts.tls) && !opts.testing?.loopbackTls);
		if (opts.tls && !opts.publicName)
			throw new Error("TLS needs the node's MagicDNS name");
		this.service = service;
		this.opts = opts;
		this.webRoot =
			opts.webRoot === undefined
				? defaultWebRoot()
				: Promise.resolve(opts.webRoot);
		this.hub = new EventHub(service, opts.hub);
		this.routes();
	}

	get port() {
		return this.boundPort;
	}

	/**
	 * Whether a browser on `node` runs on a pulsar node (this one or a pool
	 * peer): its passkey sessions last 12 h, a phone's or tablet's 7 days.
	 */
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

	/** The app's URL (what `pulsar qr` and `GET /qr` encode). */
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
			// TLS: HTTP/2, so the app's ~40 first-load files and its event stream
			// share one connection instead of queueing on six; HTTP/1.1 too
			// (federation peers, older clients) by ALPN.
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
					this.conns.add(s);
					s.once("close", () => this.conns.delete(s));
				});
			try {
				await new Promise<void>((resolveListen, reject) => {
					server.once("error", reject);
					server.listen(port, host, () => {
						server.off("error", reject);
						resolveListen();
					});
				});
			} catch (e) {
				// The first address must bind; a later one (often IPv6) may be skipped.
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
			// Every address shares the first one's port.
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

	/** Swaps in a renewed certificate without dropping connections. */
	async reloadTls() {
		if (!this.opts.tls) return;
		const ctx = await this.tlsFiles();
		for (const s of this.servers)
			(s as unknown as { setSecureContext(o: object): void }).setSecureContext(
				ctx,
			);
	}

	async close() {
		this.hub.stop();
		await Promise.all(
			this.servers.map(
				(s) =>
					new Promise<void>((done) => {
						s.close(() => done());
						(s as { closeAllConnections?: () => void }).closeAllConnections?.();
						// HTTP/2 sessions (an open event stream never ends on its own).
						for (const c of this.conns) c.destroy();
					}),
			),
		);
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

	/**
	 * The WebAuthn relying party for this node: the tailnet's MagicDNS suffix
	 * with TLS (`tail1234.ts.net`, or a Headscale base domain; shared by the
	 * pool's nodes so a home node can verify a ceremony relayed through
	 * another node's app; see `tailnetRpId`),
	 * `localhost` in loopback development (WebAuthn refuses IP addresses).
	 * Credentials still belong to the node that enrolled them; origins stay
	 * this node's own.
	 */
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
			// After TLS, per request, never inside the handshake: a slow lookup
			// holds this request only. Only a confirmed identity is kept for the
			// connection; a failed, unavailable or stale one (served while whois
			// checks the address again) is asked again next time.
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
			getFed: () => this.fed,
			onWarn: (line) => this.onWarn(line),
		});
		/** Who is calling, or a 503 to retry when that could not be found out in time. */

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
							features: [
								"tree",
								"facets",
								"send",
								"transcripts",
								"approvals",
								"stop",
							] satisfies Feature[],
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
				// The same rule as the session lifetime: a token may outlive a
				// reload only on a device that runs no pulsar (no agents there).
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
			const [hello] = await Promise.all([buildHello(c)]);
			return c.json({
				hello,
				tree: svc.tree(me, q),
				attention: svc.attention(me),
				recent: svc.recent(me, 10),
			});
		});
		// Passkey sessions: Face ID / Touch ID once, then a bearer token for
		// user-framed sends, Stop and removing passkeys.
		api.get("/tree", (c) => {
			const q = parse(Q.tree, c.req.query());
			return c.json(svc.tree(who(c), q));
		});
		api.get("/tree/:nodeId/children", (c) => {
			const q = parse(Q.children, c.req.query());
			return c.json(svc.children(who(c), c.req.param("nodeId"), q));
		});
		api.get("/project-overlaps", async (c) => {
			const me = who(c);
			this.service.authorize(me, "transcript.read");
			const q = parse(
				z
					.object({
						project: z.string().min(1).max(512),
						machine: z.string().max(256).optional(),
					})
					.strict(),
				c.req.query(),
			);
			return c.json(await this.service.ask.overlaps(q.project, q.machine, me));
		});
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
			if (!result) throw new RpcError("not_found", "no such result");
			return c.json(result);
		});
		api.post("/catch-up/read", async (c) => {
			const me = who(c);
			this.service.authorize(me, "attention");
			const { id, at } = parse(
				z
					.object({
						id: z.string().min(1).max(1024),
						at: z.number().int().nonnegative(),
					})
					.strict(),
				await jsonBody(c),
			);
			this.service.catchUp.read(me.login, id, at);
			return c.json({ ok: true });
		});
		api.get("/attention", (c) => c.json(svc.attention(who(c))));
		api.get("/sessions/saved", async (c) => {
			const { q, scope } = parse(Q.saved, c.req.query());
			return c.json(await svc.searchSavedSessions(who(c), q, scope));
		});
		api.get("/recent", (c) => {
			const q = parse(Q.recent, c.req.query());
			return c.json(svc.recent(who(c), q.limit));
		});
		api.get("/agents", (c) => {
			const q = parse(Q.agents, c.req.query());
			return c.json(svc.agents(who(c), q));
		});
		api.get("/facets", (c) => {
			const q = parse(Q.facets, c.req.query());
			return c.json(svc.facets(who(c), q));
		});
		api.get("/search", (c) => {
			const q = parse(Q.search, c.req.query());
			return c.json(svc.search(who(c), q.q));
		});
		// Message search: transcript text, so the transcript.read rule; the
		// pool answers in parallel.
		api.get("/search/messages", async (c) => {
			const q = parse(Q.searchMessages, c.req.query());
			this.service.authorize(who(c), "transcript.read", q.agent);
			if (q.saved) {
				if (q.agent)
					throw new RpcError(
						"bad_request",
						"Search saved messages or one conversation",
					);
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
					...(q.agent ? { agent: q.agent } : {}),
					...(q.cursor ? { cursor: q.cursor } : {}),
				}),
			);
		});
		api.post("/send", async (c) => {
			const body = parse(SendBody, await jsonBody(c));
			// A real send that names a session the daemon no longer knows (expired,
			// revoked) is refused, never silently sent unverified: the app proves
			// again first.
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
		// Token usage across the pool, priced here ("API estimate").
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
		// Edit a model's price (or drop the edit): used for every machine's tokens.
		api.put("/usage/prices", async (c) => {
			this.service.authorize(who(c), "usage");
			const body = parse(UsagePriceBody, await jsonBody(c));
			return c.json({
				prices: this.service.usage.setPrice(body.model, body.price),
			});
		});
		// Diagnostics: the pool at once, then each machine's `pulsar doctor`
		// report, run by its own daemon (read-only; the app asks in parallel).
		// App load errors the app reports about itself (web/public/boot.js):
		// one daemon.log line each, the last few for doctor. Rate limited.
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
				if (!report) throw new RpcError("bad_request", "not a load report");
				if (!this.service.clientErrors.add(report))
					throw new RpcError("rate_limited", "too many load reports");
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
			if (machine.length > 200) throw new RpcError("bad_request", "machine");
			return c.json(
				await this.service.machineDiagnostics(
					who(c),
					machine,
					q.refresh === "1",
				),
			);
		});
		// Plan usage limits (this node's and the peers' last readings) and when to warn.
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
				...(q.state ? { state: q.state } : {}),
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
			// A reconnect or deploy can retire the stream while this conditional PUT is in flight.
			if (!ok && c.req.query("ifOpen") !== "1")
				throw new RpcError("not_found", "no such stream; open /events again");
			return c.json({ ok });
		});
		registerAuthPushRoutes(routeCtx);
		registerAgentRoutes(routeCtx);
		registerCollabRoutes(routeCtx);
		app.route("/api/v1", api);
		app.all("/api/*", (c) =>
			c.json(
				{ error: { code: "not_found", message: "no such endpoint" } },
				404,
			),
		);

		app.get("*", (c) => this.staticFile(c));
	}

	private builtApp: { mtime: number; build: string | undefined } | null = null;

	/**
	 * The served app's build id (`<meta name="pulsar-build">`, written by
	 * web/scripts/finish-dist.ts): an open app that runs another build
	 * updates itself. Undefined when no built app is served.
	 */
	private async webBuild(): Promise<string | undefined> {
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

	/**
	 * The app folders of the older builds `pulsar setup` keeps next to this
	 * one (`<install root>/<version>/dist/web`, newest first), for pages that
	 * still run one of them (./static.ts). None when this app is not an
	 * installed build (a checkout, tests). Read again every 30 s.
	 */
	private olderWebRoots(root: string): Promise<string[]> {
		const now = Date.now();
		if (this.olderApps && now - this.olderApps.at < 30_000)
			return this.olderApps.roots;
		const roots = (async () => {
			try {
				const own = await realpath(root);
				const install = await realpath(installRoot());
				// own = <install>/<version>/dist/web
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

	/** The built app (see ./static.ts): precompressed, ETags, immutable `/_app/`. */
	private async staticFile(c: Context<Env>) {
		const root = await this.webRoot;
		if (!root) return c.text("the Pulsar app is not built on this node", 404);
		const path = c.req.path;
		const r = await serveStatic(
			root,
			path,
			{
				acceptEncoding: c.req.header("accept-encoding"),
				ifNoneMatch: c.req.header("if-none-match"),
			},
			path.startsWith("/_app/") ? await this.olderWebRoots(root) : [],
		);
		if (r.body === null) return c.body(null, 304, r.headers);
		return c.body(r.body, r.status as 200, r.headers);
	}
}
