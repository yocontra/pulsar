import { Http2ServerRequest } from "node:http2";
import type { Context, Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { isOwner } from "../federation/members.ts";
import { type Identity, IdentityUnavailable } from "../http/identity.ts";
import { operatorName } from "../human-tag.ts";
import { RpcError } from "../rpc.ts";
import type { PulsarService } from "../service/index.ts";
import {
	ATTACHMENT_PUT,
	CLIENT_ERRORS,
	CSP,
	type Env,
	type FedHandler,
	STATUS,
} from "./http-schemas.ts";

export interface MiddlewareDeps {
	app: Hono<Env>;
	service: PulsarService;
	owner: string;
	ownerId: string | null;
	sharingOwner: string;
	allowedHosts: Set<string>;
	allowedOrigins: Set<string>;
	identify: (c: Context<Env>) => Promise<Identity | null>;
	getFed: () => FedHandler | null;
	onWarn: (line: string) => void;
}

export function installHttpMiddleware(deps: MiddlewareDeps) {
	const { app, service } = deps;
	const sharing = service.sharing;
	const refuse = (
		c: Context<Env>,
		status: 403 | 421,
		code: string,
		message: string,
	) => c.json({ error: { code, message } }, status);
	const identity = async (
		c: Context<Env>,
	): Promise<{ who: Identity | null } | { retry: Response }> => {
		try {
			return { who: await deps.identify(c) };
		} catch (e) {
			if (!(e instanceof IdentityUnavailable)) throw e;
			return {
				retry: c.json(
					{ error: { code: "identity_unavailable", message: e.message } },
					503,
					{ "Retry-After": "2" },
				),
			};
		}
	};

	// Security headers on everything, refusals and errors included.
	app.use("*", async (c, next) => {
		await next();
		const h = c.res.headers;
		const csp = h.get("Content-Security-Policy");
		// A route's own sandbox CSP (transcript media / visual preview) is stricter: keep it.
		if (!csp?.startsWith("sandbox")) h.set("Content-Security-Policy", CSP);
		h.set("X-Content-Type-Options", "nosniff");
		h.set("Referrer-Policy", "no-referrer");
		h.set(
			"X-Frame-Options",
			csp?.startsWith("sandbox allow-scripts") ? "SAMEORIGIN" : "DENY",
		);
		h.set("Cross-Origin-Opener-Policy", "same-origin");
		const cacheable = c.get("cacheControl");
		if (cacheable && c.res.status === 200) h.set("Cache-Control", cacheable);
		else if (c.req.path.startsWith("/api/")) h.set("Cache-Control", "no-store");
		else if (!h.has("Cache-Control")) h.set("Cache-Control", "no-cache");
	});

	// Host, Origin and fetch-site: the browser-side checks.
	app.use("*", async (c, next) => {
		// HTTP/2 names the host in :authority (no Host header).
		const incoming = c.env?.incoming;
		const host = (
			c.req.header("host") ??
			(incoming instanceof Http2ServerRequest ? incoming.authority : "") ??
			""
		).toLowerCase();
		if (!deps.allowedHosts.has(host))
			return refuse(c, 421, "bad_host", `unknown host ${host || "(none)"}`);
		const origin = c.req.header("origin");
		if (origin !== undefined && !deps.allowedOrigins.has(origin))
			return refuse(c, 403, "bad_origin", "origin not allowed");
		if (c.req.header("sec-fetch-site") === "cross-site")
			return refuse(c, 403, "bad_origin", "cross-site request");
		await next();
	});

	// Federation: pool nodes (the owner's, or allowed tagged nodes) as peers.
	// The handler checks the connection's identity itself; a tagged node
	// never gets past the owner check below.
	app.all("/fed/*", async (c) => {
		const fed = deps.getFed();
		if (!fed)
			return c.json(
				{
					error: { code: "not_found", message: "this node is not in a pool" },
				},
				404,
			);
		const id = await identity(c);
		if ("retry" in id) return id.retry;
		return fed.handle(c.req.raw, id.who);
	});

	// Identity: the connection's Tailscale identity must be the pool owner.
	app.use("*", async (c, next) => {
		const id = await identity(c);
		if ("retry" in id) return id.retry;
		const who = id.who;
		if (!who)
			return refuse(c, 403, "not_owner", "could not identify this connection");
		const owner = isOwner(who, deps.owner, deps.ownerId);
		const sharedPath =
			c.req.path === "/api/v1/shared" ||
			c.req.path.startsWith("/api/v1/shared/");
		const shellPath =
			c.req.method === "GET" &&
			([
				"/",
				"/shared",
				"/boot.js",
				"/prefs.js",
				"/preload.js",
				"/icon.svg",
				"/icon-192.png",
				"/apple-touch-icon.png",
				"/harness-marks.svg",
				"/manifest.webmanifest",
			].includes(c.req.path) ||
				c.req.path.startsWith("/_app/"));
		const proofPath =
			c.req.method === "POST" &&
			[
				"/api/v1/session/options",
				"/api/v1/session/verify",
				"/api/v1/passkeys/register/options",
				"/api/v1/passkeys/register/verify",
			].includes(c.req.path);
		if (
			!owner &&
			!(
				who.sharedOperator &&
				(c.req.path.startsWith("/api/v1/") || shellPath) &&
				sharing.any(deps.sharingOwner)
			)
		)
			return refuse(
				c,
				403,
				"not_owner",
				`${who.login} is not this pool's owner`,
			);
		// A node the user denied (`pulsar mesh deny`) loses the app too.
		if (service.poolMembers.entry(who.nodeId)?.verdict === "deny")
			return refuse(
				c,
				403,
				"not_owner",
				`${who.node} is denied from this pool`,
			);
		c.set("teamIdentity", !owner);
		c.set(
			"teamApp",
			!owner && !sharedPath && !proofPath && c.req.path !== "/api/v1/hello",
		);
		// A passkey session (Authorization: Bearer) marks the user as present.
		const bearer = /^Bearer\s+(\S+)$/i.exec(
			c.req.header("authorization") ?? "",
		)?.[1];
		const login = owner ? who.login : who.sharedOperator!;
		const session = bearer
			? service.userSessions.check(bearer, login, who.nodeId)
			: null;
		c.set("session", session);
		c.set("principal", {
			kind: "human",
			login,
			node: who.node,
			nodeId: who.nodeId,
			name: operatorName(who.displayName, who.login),
			...(who.os ? { os: who.os } : {}),
			...(session ? { verified: true } : {}),
		});
		await next();
	});

	// API: CORS for allowed origins, then the custom-header check.
	app.use("/api/*", async (c, next) => {
		const origin = c.req.header("origin");
		if (c.req.method === "OPTIONS") {
			if (!origin) return c.body(null, 204);
			return c.body(null, 204, {
				"Access-Control-Allow-Origin": origin,
				"Access-Control-Allow-Methods": "GET, POST, PUT, PATCH, DELETE",
				"Access-Control-Allow-Headers":
					"X-Pulsar, Content-Type, Last-Event-ID, Authorization",
				"Access-Control-Max-Age": "600",
				Vary: "Origin",
			});
		}
		const path = c.req.path;
		const sameOrigin = c.req.header("sec-fetch-site") === "same-origin";
		const exempt =
			(c.req.method === "GET" &&
				(path === "/api/v1/hello" ||
					(sameOrigin &&
						(path === "/api/v1/events" ||
							path === "/api/v1/qr" ||
							/^\/api\/v1\/hitl\/[^/]+\/visual$/.test(path))))) ||
			// An app load error sent by `navigator.sendBeacon`, which can't
			// add headers; same-origin only (pages can't forge that header).
			(c.req.method === "POST" && sameOrigin && path === CLIENT_ERRORS);
		if (c.req.header("x-pulsar") !== "1" && !exempt)
			return refuse(
				c,
				403,
				"missing_header",
				"API calls need the X-Pulsar: 1 header",
			);
		await next();
		if (origin) {
			c.res.headers.set("Access-Control-Allow-Origin", origin);
			c.res.headers.append("Vary", "Origin");
		}
	});

	const jsonLimit = bodyLimit({
		maxSize: 2 * 1024 * 1024,
		onError: (c) =>
			c.json(
				{ error: { code: "too_large", message: "the body is over 2 MB" } },
				413,
			),
	});
	// An attachment's bytes stream with their own limit (src/service/attachments.ts).
	app.use("/api/*", (c, next) =>
		c.req.method === "PUT" && ATTACHMENT_PUT.test(c.req.path)
			? next()
			: jsonLimit(c, next),
	);

	app.onError((err, c) => {
		// Internal errors keep their details in the daemon log, not the response.
		if (!(err instanceof RpcError))
			deps.onWarn(`http ${c.req.method} ${c.req.path}: ${err.message}`);
		const e =
			err instanceof RpcError
				? err
				: new RpcError("internal", "internal error");
		const status = (STATUS[e.code] ?? 500) as 400;
		return c.json(
			{
				error: { code: e.code, message: e.message },
				...(e.data && typeof e.data === "object" ? e.data : {}),
			},
			status,
		);
	});
}
