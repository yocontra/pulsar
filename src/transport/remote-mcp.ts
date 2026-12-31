import { randomUUID } from "node:crypto";
import type { Server } from "node:http";
import { createAdaptorServer } from "@hono/node-server";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { streamSSE } from "hono/streaming";
import { daemonLog } from "../log.ts";
import { McpCore, RpcFailure } from "../mcp-server.ts";
import {
	PULSAR_TOOL_INSTRUCTIONS,
	type PulsarToolSession,
	registerPulsarTools,
} from "../mcp-tools.ts";
import {
	externalOrigin,
	type RemoteMcpOAuthStore,
	renderAuthorizePage,
} from "../remote-mcp/oauth.ts";
import {
	deliverWebhookWake,
	type RemoteMcpTokenRecord,
	type RemoteMcpTokenStore,
} from "../remote-mcp/tokens.ts";
import type { Caller } from "../service/caller.ts";
import type { PulsarService } from "../service/index.ts";
import type { DeliveredMessage, PublicAgent, Registration } from "../types.ts";
import { VERSION } from "../version.ts";
import { checkBindAddress } from "./http.ts";

const MAX_BODY_BYTES = 1 * 1024 * 1024;
const MAX_SESSIONS = 64;
const SESSION_IDLE_MS = 30 * 60_000;
const RATE_LIMIT_WINDOW_MS = 60_000;
const RATE_LIMIT_MAX = 120;
const PAIR_RATE_LIMIT_MAX = 20;
const SSE_KEEPALIVE_MS = 25_000;
const SWEEP_MS = 60_000;
function authorizeCsp(redirectUri: string): string {
	const origin = new URL(redirectUri).origin;
	return `default-src 'none'; style-src 'unsafe-inline'; form-action 'self' ${origin}; frame-ancestors 'none'`;
}

interface JsonRpcRequest {
	jsonrpc?: unknown;
	id?: string | number | null;
	method?: unknown;
	params?: unknown;
}

interface RemoteSession {
	id: string;
	token: RemoteMcpTokenRecord;
	core: McpCore;
	caller: Caller;
	closed: AbortController;
	me: PublicAgent | null;
	unread: number | null;
	unreadAt: number;
	lastActivity: number;
	ready: Promise<void> | null;
	listeners: Set<(msg: DeliveredMessage) => void>;
}

export interface RemoteMcpOptions {
	host?: string;
	port: number;
	publicUrl?: string;
	tokens?: RemoteMcpTokenStore;
	oauth?: RemoteMcpOAuthStore;
}

export class RemoteMcpTransport {
	readonly app = new Hono();
	private readonly service: PulsarService;
	private readonly tokens: RemoteMcpTokenStore;
	private readonly oauth: RemoteMcpOAuthStore;
	private readonly publicUrl?: string;
	private readonly host: string;
	private readonly requestedPort: number;
	private server: Server | null = null;
	private boundPort = 0;
	private readonly sessions = new Map<string, RemoteSession>();
	/** One caller for each webhook token. It outlives the token's sessions. */
	private readonly wakes = new Map<string, AbortController>();
	private readonly rateBuckets = new Map<string, number[]>();
	private sweepTimer: ReturnType<typeof setInterval> | null = null;

	constructor(service: PulsarService, opts: RemoteMcpOptions) {
		const host = opts.host ?? "127.0.0.1";
		checkBindAddress(host, false);
		this.service = service;
		this.tokens = opts.tokens ?? service.remoteMcpTokens;
		this.oauth = opts.oauth ?? service.remoteMcpOAuth;
		this.publicUrl = opts.publicUrl;
		this.host = host;
		this.requestedPort = opts.port;
		this.routes();
	}

	get port(): number {
		return this.boundPort;
	}

	get url(): string {
		return `http://${this.host}:${this.boundPort}/mcp`;
	}

	async listen(): Promise<void> {
		if (this.server) return;
		const server = createAdaptorServer({ fetch: this.app.fetch }) as Server;
		await new Promise<void>((resolve, reject) => {
			server.once("error", reject);
			server.listen(this.requestedPort, this.host, () => {
				server.off("error", reject);
				const addr = server.address();
				if (addr && typeof addr === "object") this.boundPort = addr.port;
				resolve();
			});
		});
		this.server = server;
		this.sweepTimer = setInterval(() => this.sweepIdle(), SWEEP_MS);
		this.sweepTimer.unref();
		this.syncWakes();
	}

	async close(): Promise<void> {
		if (this.sweepTimer) {
			clearInterval(this.sweepTimer);
			this.sweepTimer = null;
		}
		for (const id of this.sessions.keys()) this.dropSession(id);
		for (const id of this.wakes.keys()) this.dropWake(id);
		const server = this.server;
		this.server = null;
		if (!server) return;
		await new Promise<void>((resolve) => server.close(() => resolve()));
	}

	revokeTokenSessions(tokenId: string): void {
		for (const [id, session] of this.sessions.entries()) {
			if (session.token.id === tokenId) this.dropSession(id);
		}
		this.dropWake(tokenId);
	}

	private dropWake(tokenId: string): void {
		const wake = this.wakes.get(tokenId);
		this.wakes.delete(tokenId);
		wake?.abort();
	}

	/** Keeps a webhook peer online with no session, also after a restart. */
	private syncWakes(): void {
		const peers = this.tokens.webhookPeers();
		const ids = new Set(peers.map((p) => p.id));
		for (const id of this.wakes.keys()) if (!ids.has(id)) this.dropWake(id);
		for (const token of peers) {
			if (this.wakes.has(token.id)) continue;
			const closed = new AbortController();
			const caller: Caller = {
				principal: { kind: "terminal" },
				closed: closed.signal,
				emit: (event, data) => {
					if (event === "message")
						void deliverWebhookWake(token, data as DeliveredMessage);
				},
				close: () => this.dropWake(token.id),
			};
			this.wakes.set(token.id, closed);
			this.service.attach(caller);
			try {
				this.register(caller, token);
			} catch (e) {
				this.dropWake(token.id);
				daemonLog(
					`remote-mcp webhook peer ${token.id} is not online: ${(e as Error).message}`,
				);
			}
		}
	}

	private register(caller: Caller, token: RemoteMcpTokenRecord) {
		const registration: Registration = {
			role: "mcp",
			harness: token.harness,
			sessionId: `remote-mcp:${token.id}`,
			pid: null,
			cwd: null,
			project: null,
			branch: null,
			name: token.name,
			tags: ["cloud", "remote-mcp", ...token.tags],
			capabilities: ["acks"],
			meta: { remoteMcp: "1", tokenId: token.id },
		};
		this.service.setRole(caller, "mcp");
		return this.service.registerAgent(caller, registration);
	}

	private dropSession(id: string): void {
		const session = this.sessions.get(id);
		if (!session) return;
		this.sessions.delete(id);
		session.listeners.clear();
		session.closed.abort();
	}

	private sweepIdle(now = Date.now()): void {
		for (const [id, session] of this.sessions.entries()) {
			if (session.listeners.size) continue;
			if (now - session.lastActivity > SESSION_IDLE_MS) this.dropSession(id);
		}
		this.syncWakes();
	}

	private checkRateLimit(bucket: string, max = RATE_LIMIT_MAX): boolean {
		const now = Date.now();
		const cutoff = now - RATE_LIMIT_WINDOW_MS;
		const kept = (this.rateBuckets.get(bucket) ?? []).filter((t) => t > cutoff);
		if (kept.length >= max) {
			this.rateBuckets.set(bucket, kept);
			return false;
		}
		kept.push(now);
		this.rateBuckets.set(bucket, kept);
		return true;
	}

	private originOf(req: Request): string {
		return externalOrigin(req.url, req.headers, this.publicUrl);
	}

	private unauthorized(origin: string): Response {
		return new Response(JSON.stringify({ error: "Unauthorized" }), {
			status: 401,
			headers: {
				"Content-Type": "application/json",
				"WWW-Authenticate": `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp"`,
				"Access-Control-Allow-Origin": "*",
				"Access-Control-Expose-Headers": "Mcp-Session-Id",
				"Cache-Control": "no-store",
				"X-Content-Type-Options": "nosniff",
				"Referrer-Policy": "no-referrer",
			},
		});
	}

	private authenticate(
		authHeader: string | undefined,
	): RemoteMcpTokenRecord | null {
		const match = /^Bearer\s+(\S+)$/i.exec(authHeader ?? "");
		if (!match) return null;
		return this.tokens.authenticate(match[1]!);
	}

	private createSession(token: RemoteMcpTokenRecord): RemoteSession {
		if (this.sessions.size >= MAX_SESSIONS) {
			this.sweepIdle();
			if (this.sessions.size >= MAX_SESSIONS) {
				let oldest: RemoteSession | null = null;
				for (const s of this.sessions.values()) {
					if (!oldest || s.lastActivity < oldest.lastActivity) oldest = s;
				}
				if (oldest) this.dropSession(oldest.id);
			}
		}
		const id = randomUUID();
		const closed = new AbortController();
		const listeners = new Set<(msg: DeliveredMessage) => void>();
		const core = new McpCore(
			{ name: "pulsar", version: VERSION },
			PULSAR_TOOL_INSTRUCTIONS,
		);
		const caller: Caller = {
			principal: { kind: "terminal" },
			closed: closed.signal,
			emit: (event, data) => {
				if (event !== "message") return;
				const msg = data as DeliveredMessage;
				if (session.unread !== null) {
					session.unread++;
					session.unreadAt = Date.now();
				}
				for (const listener of listeners) listener(msg);
			},
			close: () => this.dropSession(id),
		};
		const session: RemoteSession = {
			id,
			token,
			core,
			caller,
			closed,
			me: null,
			unread: null,
			unreadAt: 0,
			lastActivity: Date.now(),
			ready: null,
			listeners,
		};
		this.service.attach(caller);

		const ensureReady = async (): Promise<PulsarToolSession> => {
			if (!session.ready) {
				session.ready = Promise.resolve()
					.then(() => {
						const agent = this.register(caller, token);
						session.me = this.service.publicAgent(agent);
						session.unread = this.service.unreadFor(agent);
						session.unreadAt = Date.now();
						if (token.webhookUrl) this.syncWakes();
					})
					.catch((err) => {
						session.ready = null;
						throw err;
					});
			}
			await session.ready;
			return toolSession;
		};

		const toolSession: PulsarToolSession = {
			get me() {
				return session.me;
			},
			set me(v) {
				session.me = v;
			},
			get unread() {
				return session.unread;
			},
			set unread(v) {
				session.unread = v;
			},
			get unreadAt() {
				return session.unreadAt;
			},
			set unreadAt(v) {
				session.unreadAt = v;
			},
			call: async <T>(method: string, params?: Record<string, unknown>) => {
				await ensureReady();
				return (await this.service.handle(caller, method, params ?? {})) as T;
			},
		};

		registerPulsarTools(
			(tool) => core.tool(tool),
			async () => ensureReady(),
			() => {
				session.lastActivity = Date.now();
			},
		);

		if (!token.allowManage) {
			core.deleteTool("manage_agent");
		}
		if (!token.allowInspectFiles) {
			const inspect = core.getTool("inspect_agent");
			if (inspect) {
				const orig = inspect.handler;
				core.tool({
					...inspect,
					handler: async (args, meta) => {
						const view =
							args && typeof args === "object"
								? (args as Record<string, unknown>).view
								: undefined;
						if (view === "files") {
							return {
								content: [
									{
										type: "text",
										text: 'Error: view="files" is disabled for this Remote MCP token.',
									},
								],
								isError: true,
							};
						}
						return orig(args, meta);
					},
				});
			}
		}

		this.sessions.set(id, session);
		return session;
	}

	private findDefaultSessionForToken(tokenId: string): RemoteSession | null {
		for (const s of this.sessions.values()) {
			if (s.token.id === tokenId) return s;
		}
		return null;
	}

	private routes() {
		const app = this.app;
		app.use("*", async (c, next) => {
			const cors = {
				"Access-Control-Allow-Origin": "*",
				"Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
				"Access-Control-Allow-Headers":
					"Authorization, Content-Type, Mcp-Session-Id, MCP-Protocol-Version",
				"Access-Control-Expose-Headers": "Mcp-Session-Id",
			};
			if (c.req.method === "OPTIONS") {
				return c.body(null, 204, cors);
			}
			await next();
			for (const [k, v] of Object.entries(cors)) c.res.headers.set(k, v);
			c.res.headers.set("Cache-Control", "no-store");
			c.res.headers.set("X-Content-Type-Options", "nosniff");
			c.res.headers.set("Referrer-Policy", "no-referrer");
		});

		app.get("/health", (c) => c.json({ ok: true }));

		const protectedResourceMetadata = (origin: string) => ({
			resource: `${origin}/mcp`,
			authorization_servers: [origin],
			scopes_supported: ["mcp:tools", "offline_access"],
			bearer_methods_supported: ["header"],
		});
		app.get("/.well-known/oauth-protected-resource", (c) =>
			c.json(protectedResourceMetadata(this.originOf(c.req.raw))),
		);
		app.get("/.well-known/oauth-protected-resource/mcp", (c) =>
			c.json(protectedResourceMetadata(this.originOf(c.req.raw))),
		);
		app.get("/.well-known/oauth-authorization-server", (c) => {
			const origin = this.originOf(c.req.raw);
			return c.json({
				issuer: origin,
				authorization_endpoint: `${origin}/oauth/authorize`,
				token_endpoint: `${origin}/oauth/token`,
				registration_endpoint: `${origin}/oauth/register`,
				response_types_supported: ["code"],
				grant_types_supported: ["authorization_code", "refresh_token"],
				token_endpoint_auth_methods_supported: ["none"],
				code_challenge_methods_supported: ["S256"],
				scopes_supported: ["mcp:tools", "offline_access"],
			});
		});

		const oauthLimit = bodyLimit({
			maxSize: 64 * 1024,
			onError: (c) =>
				c.json(
					{
						error: "invalid_request",
						error_description: "Request body exceeds 64 KB",
					},
					413,
				),
		});

		app.post("/oauth/register", oauthLimit, async (c) => {
			if (!this.checkRateLimit("oauth:register", PAIR_RATE_LIMIT_MAX)) {
				return c.json({ error: "too_many_requests" }, 429);
			}
			try {
				const body = await c.req.json();
				return c.json(this.oauth.registerClient(body), 201);
			} catch (e) {
				return c.json(
					{
						error: "invalid_client_metadata",
						error_description: (e as Error).message,
					},
					400,
				);
			}
		});

		const authorizeParams = (get: (k: string) => string) => ({
			responseType: get("response_type"),
			clientId: get("client_id").trim(),
			redirectUri: get("redirect_uri").trim(),
			state: get("state"),
			codeChallenge: get("code_challenge").trim(),
			codeChallengeMethod: get("code_challenge_method").trim(),
			resource: get("resource").trim(),
			scope: get("scope").trim() || "mcp:tools offline_access",
		});

		app.get("/oauth/authorize", (c) => {
			const p = authorizeParams((k) => c.req.query(k) ?? "");
			if (p.responseType !== "code") {
				return c.json({ error: "unsupported_response_type" }, 400);
			}
			if (p.codeChallengeMethod !== "S256" || !p.codeChallenge) {
				return c.json(
					{
						error: "invalid_request",
						error_description: "PKCE S256 code_challenge is required",
					},
					400,
				);
			}
			const client = this.oauth.validateClientRedirect(
				p.clientId,
				p.redirectUri,
			);
			if (!client) {
				return c.json(
					{
						error: "invalid_client",
						error_description: "Unknown client_id or disallowed redirect_uri",
					},
					400,
				);
			}
			const redirectHost = new URL(p.redirectUri).host;
			return c.html(
				renderAuthorizePage({
					clientName: client.clientName,
					redirectHost,
					clientId: p.clientId,
					redirectUri: p.redirectUri,
					state: p.state,
					codeChallenge: p.codeChallenge,
					codeChallengeMethod: p.codeChallengeMethod,
					resource: p.resource || `${this.originOf(c.req.raw)}/mcp`,
					scope: p.scope,
				}),
				200,
				{ "Content-Security-Policy": authorizeCsp(p.redirectUri) },
			);
		});

		app.post("/oauth/authorize", oauthLimit, async (c) => {
			if (!this.checkRateLimit("oauth:pair", PAIR_RATE_LIMIT_MAX)) {
				return c.json({ error: "too_many_requests" }, 429);
			}
			const form = await c.req.parseBody();
			const strField = (k: string) =>
				typeof form[k] === "string" ? (form[k] as string) : "";
			const p = authorizeParams(strField);
			const pairingCode = strField("pairing_code").trim();
			if (p.codeChallengeMethod !== "S256" || !p.codeChallenge) {
				return c.json(
					{
						error: "invalid_request",
						error_description: "PKCE S256 code_challenge is required",
					},
					400,
				);
			}
			const client = this.oauth.validateClientRedirect(
				p.clientId,
				p.redirectUri,
			);
			if (!client) {
				return c.json(
					{
						error: "invalid_client",
						error_description: "Unknown client_id or disallowed redirect_uri",
					},
					400,
				);
			}
			const spec = this.oauth.consumePairing(pairingCode);
			if (!spec) {
				return c.html(
					renderAuthorizePage({
						clientName: client.clientName,
						redirectHost: new URL(p.redirectUri).host,
						clientId: p.clientId,
						redirectUri: p.redirectUri,
						state: p.state,
						codeChallenge: p.codeChallenge,
						codeChallengeMethod: p.codeChallengeMethod,
						resource: p.resource || `${this.originOf(c.req.raw)}/mcp`,
						scope: p.scope,
						error:
							"Invalid or expired pairing code. Generate a new code with `pulsar remote-mcp pair`.",
					}),
					400,
					{ "Content-Security-Policy": authorizeCsp(p.redirectUri) },
				);
			}
			const code = this.oauth.issueAuthCode({
				clientId: p.clientId,
				redirectUri: p.redirectUri,
				codeChallenge: p.codeChallenge,
				resource: p.resource || `${this.originOf(c.req.raw)}/mcp`,
				spec,
			});
			const target = new URL(p.redirectUri);
			target.searchParams.set("code", code);
			if (p.state) target.searchParams.set("state", p.state);
			return c.redirect(target.toString(), 302);
		});

		app.post("/oauth/token", oauthLimit, async (c) => {
			if (!this.checkRateLimit("oauth:token", RATE_LIMIT_MAX)) {
				return c.json({ error: "too_many_requests" }, 429);
			}
			let body: Record<string, unknown> = {};
			const contentType = c.req.header("content-type") ?? "";
			try {
				if (contentType.includes("application/json")) {
					const raw = await c.req.json();
					if (raw && typeof raw === "object" && !Array.isArray(raw)) {
						body = raw as Record<string, unknown>;
					}
				} else {
					body = (await c.req.parseBody()) as Record<string, unknown>;
				}
			} catch {
				return c.json({ error: "invalid_request" }, 400);
			}
			const field = (k: string) =>
				typeof body[k] === "string" ? (body[k] as string).trim() : "";
			const grantType = field("grant_type");
			let clientId = field("client_id");
			if (!clientId) {
				const auth = c.req.header("authorization") ?? "";
				const basic = /^Basic\s+(\S+)$/i.exec(auth);
				if (basic) {
					try {
						const decoded = Buffer.from(basic[1]!, "base64").toString("utf8");
						const colon = decoded.indexOf(":");
						const rawId = colon >= 0 ? decoded.slice(0, colon) : decoded;
						clientId = decodeURIComponent(rawId).trim();
					} catch {}
				}
			}
			if (grantType === "authorization_code") {
				const exchanged = this.oauth.exchangeAuthCode({
					code: field("code"),
					clientId,
					redirectUri: field("redirect_uri"),
					codeVerifier: field("code_verifier"),
				});
				if (!exchanged) {
					return c.json(
						{
							error: "invalid_grant",
							error_description: "Invalid authorization code or PKCE verifier",
						},
						400,
					);
				}
				const issued = this.tokens.createOAuthToken(
					exchanged.spec,
					exchanged.clientId,
				);
				for (const id of issued.replacedIds) this.revokeTokenSessions(id);
				this.syncWakes();
				return c.json({
					access_token: issued.accessToken,
					token_type: "Bearer",
					expires_in: issued.expiresIn,
					refresh_token: issued.refreshToken,
					scope: "mcp:tools offline_access",
				});
			}
			if (grantType === "refresh_token") {
				const rotated = this.tokens.rotateRefreshToken(
					field("refresh_token"),
					clientId,
				);
				if (!rotated) {
					return c.json(
						{
							error: "invalid_grant",
							error_description: "Invalid or expired refresh token",
						},
						400,
					);
				}
				return c.json({
					access_token: rotated.accessToken,
					token_type: "Bearer",
					expires_in: rotated.expiresIn,
					refresh_token: rotated.refreshToken,
					scope: "mcp:tools offline_access",
				});
			}
			return c.json({ error: "unsupported_grant_type" }, 400);
		});

		const limit = bodyLimit({
			maxSize: MAX_BODY_BYTES,
			onError: (c) =>
				c.json(
					{
						jsonrpc: "2.0",
						id: null,
						error: { code: -32600, message: "Request body exceeds 1 MB" },
					},
					413,
				),
		});

		app.post("/mcp", limit, async (c) => {
			const bearer = c.req.header("authorization");
			let token = this.authenticate(bearer);
			if (!token) return this.unauthorized(this.originOf(c.req.raw));
			if (!this.checkRateLimit(token.id)) {
				return c.json({ error: "Rate limit exceeded" }, 429);
			}
			let payload: unknown;
			try {
				payload = await c.req.json();
			} catch {
				return c.json(
					{
						jsonrpc: "2.0",
						id: null,
						error: { code: -32700, message: "Invalid JSON" },
					},
					400,
				);
			}
			// A slow body can outlast a new pairing or a revoke.
			token = this.authenticate(bearer);
			if (!token) return this.unauthorized(this.originOf(c.req.raw));
			const isBatch = Array.isArray(payload);
			const messages = (isBatch ? payload : [payload]) as JsonRpcRequest[];
			if (messages.length === 0) {
				return c.json(
					{
						jsonrpc: "2.0",
						id: null,
						error: { code: -32600, message: "Empty batch" },
					},
					400,
				);
			}
			const sessionHeader = c.req.header("mcp-session-id")?.trim();
			let session: RemoteSession;
			if (sessionHeader) {
				const existing = this.sessions.get(sessionHeader);
				if (!existing) {
					return c.json({ error: "Session not found" }, 404);
				}
				if (existing.token.id !== token.id) {
					return c.json({ error: "Forbidden" }, 403);
				}
				session = existing;
			} else {
				const isInit = messages.some((m) => m?.method === "initialize");
				session = isInit
					? this.createSession(token)
					: (this.findDefaultSessionForToken(token.id) ??
						this.createSession(token));
			}
			session.lastActivity = Date.now();
			const responses: Record<string, unknown>[] = [];
			for (const msg of messages) {
				if (session.closed.signal.aborted)
					return c.json({ error: "Session not found" }, 404);
				if (
					!msg ||
					typeof msg !== "object" ||
					msg.jsonrpc !== "2.0" ||
					typeof msg.method !== "string"
				) {
					responses.push({
						jsonrpc: "2.0",
						id: null,
						error: { code: -32600, message: "Invalid Request" },
					});
					continue;
				}
				if (msg.id === undefined) continue;
				if (typeof msg.id !== "string" && typeof msg.id !== "number") {
					responses.push({
						jsonrpc: "2.0",
						id: null,
						error: { code: -32600, message: "Invalid Request id" },
					});
					continue;
				}
				const params =
					msg.params &&
					typeof msg.params === "object" &&
					!Array.isArray(msg.params)
						? (msg.params as Record<string, unknown>)
						: {};
				try {
					const result = await session.core.handle(msg.method, params);
					responses.push({ jsonrpc: "2.0", id: msg.id, result });
				} catch (e) {
					responses.push({
						jsonrpc: "2.0",
						id: msg.id,
						error: {
							code: e instanceof RpcFailure ? e.code : -32603,
							message: (e as Error).message,
						},
					});
				}
			}
			c.header("Mcp-Session-Id", session.id);
			if (responses.length === 0) {
				return c.body(null, 202);
			}
			return c.json(isBatch ? responses : responses[0]);
		});

		app.get("/mcp", (c) => {
			const token = this.authenticate(c.req.header("authorization"));
			if (!token) return this.unauthorized(this.originOf(c.req.raw));
			if (!this.checkRateLimit(token.id)) {
				return c.json({ error: "Rate limit exceeded" }, 429);
			}
			const sessionHeader = c.req.header("mcp-session-id")?.trim();
			if (!sessionHeader) {
				return c.json({ error: "Missing Mcp-Session-Id header" }, 400);
			}
			const session = this.sessions.get(sessionHeader);
			if (!session) return c.json({ error: "Session not found" }, 404);
			if (session.token.id !== token.id)
				return c.json({ error: "Forbidden" }, 403);
			session.lastActivity = Date.now();
			return streamSSE(c, async (stream) => {
				let open = true;
				const close = () => {
					open = false;
				};
				const listener = (msg: DeliveredMessage) => {
					if (!open) return;
					void stream
						.writeSSE({
							event: "message",
							data: JSON.stringify({
								jsonrpc: "2.0",
								method: "notifications/message",
								params: {
									level: "info",
									logger: "pulsar",
									data: msg,
								},
							}),
						})
						.catch(close);
				};
				session.listeners.add(listener);
				session.closed.signal.addEventListener("abort", close, { once: true });
				const keepalive = setInterval(() => {
					if (!open) return;
					session.lastActivity = Date.now();
					void stream.write(": keepalive\n\n").catch(close);
				}, SSE_KEEPALIVE_MS);
				keepalive.unref();
				stream.onAbort(close);
				try {
					await new Promise<void>((resolve) => {
						const done = () => {
							close();
							resolve();
						};
						session.closed.signal.addEventListener("abort", done, {
							once: true,
						});
						stream.onAbort(done);
						if (!open) done();
					});
				} finally {
					clearInterval(keepalive);
					session.listeners.delete(listener);
				}
			});
		});

		app.delete("/mcp", (c) => {
			const token = this.authenticate(c.req.header("authorization"));
			if (!token) return this.unauthorized(this.originOf(c.req.raw));
			if (!this.checkRateLimit(token.id)) {
				return c.json({ error: "Rate limit exceeded" }, 429);
			}
			const sessionHeader = c.req.header("mcp-session-id")?.trim();
			if (!sessionHeader) {
				return c.json({ error: "Missing Mcp-Session-Id header" }, 400);
			}
			const session = this.sessions.get(sessionHeader);
			if (!session) return c.json({ error: "Session not found" }, 404);
			if (session.token.id !== token.id)
				return c.json({ error: "Forbidden" }, 403);
			this.dropSession(sessionHeader);
			return c.body(null, 204);
		});

		app.onError((err, c) => {
			daemonLog(`remote-mcp: ${err.message}`);
			return c.json({ error: "internal error" }, 500);
		});
	}
}
