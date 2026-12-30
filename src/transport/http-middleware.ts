import { Http2ServerRequest } from "node:http2";
import type { Context, Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { operatorName } from "../human-tag.ts";
import { type Identity, IdentityUnavailable } from "../net/identity.ts";
import { RpcError } from "../rpc.ts";
import type { PulsarService } from "../service/index.ts";
import { isOwner } from "../service/pool-members.ts";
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
	pluginAllowTeam?: (path: string) => boolean;
	pluginMaxBodyBytes?: (path: string) => number | undefined;
	onWarn: (line: string) => void;
}

const SHELL_PATHS = new Set([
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
]);
const PROOF_PATHS = new Set([
	"/api/v1/session/options",
	"/api/v1/session/verify",
	"/api/v1/passkeys/register/options",
	"/api/v1/passkeys/register/verify",
]);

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

	app.use("*", async (c, next) => {
		service.touch();
		await next();
		const h = c.res.headers;
		const explicitCsp = c.get("csp");
		const explicitFrame = c.get("frameOptions");
		const csp = h.get("Content-Security-Policy");
		const isUntrustedPluginRoute =
			c.req.path.startsWith("/api/plugins/") &&
			!/^\/api\/plugins\/artifacts\/frame\/[^/]+\/[^/]+$/.test(c.req.path);
		const allowSandboxCsp =
			!isUntrustedPluginRoute && csp?.startsWith("sandbox");
		if (explicitCsp) h.set("Content-Security-Policy", explicitCsp);
		else if (!allowSandboxCsp) h.set("Content-Security-Policy", CSP);
		h.set("X-Content-Type-Options", "nosniff");
		h.set("Referrer-Policy", "no-referrer");
		h.set(
			"X-Frame-Options",
			explicitFrame ??
				(!isUntrustedPluginRoute && csp?.startsWith("sandbox allow-scripts")
					? "SAMEORIGIN"
					: "DENY"),
		);
		h.set("Cross-Origin-Opener-Policy", "same-origin");
		const cacheable = c.get("cacheControl");
		if (cacheable && c.res.status === 200) h.set("Cache-Control", cacheable);
		else if (c.req.path.startsWith("/api/")) h.set("Cache-Control", "no-store");
		else if (!h.has("Cache-Control")) h.set("Cache-Control", "no-cache");
	});

	app.use("*", async (c, next) => {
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

	app.use("*", async (c, next) => {
		const id = await identity(c);
		if ("retry" in id) return id.retry;
		const who = id.who;
		if (!who)
			return refuse(c, 403, "not_owner", "could not identify this connection");
		const owner = isOwner(who, deps.owner, deps.ownerId);
		const path = c.req.path;
		const sharedPath =
			path === "/api/v1/shared" || path.startsWith("/api/v1/shared/");
		const shellPath =
			c.req.method === "GET" &&
			(SHELL_PATHS.has(path) || path.startsWith("/_app/"));
		const proofPath = c.req.method === "POST" && PROOF_PATHS.has(path);
		const pluginAllowedTeam =
			!owner && who.sharedOperator && (deps.pluginAllowTeam?.(path) ?? false);
		if (
			!owner &&
			!pluginAllowedTeam &&
			!(
				who.sharedOperator &&
				(path.startsWith("/api/v1/") || shellPath) &&
				sharing.any(deps.sharingOwner)
			)
		)
			return refuse(
				c,
				403,
				"not_owner",
				`${who.login} is not this pool's owner`,
			);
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
			!owner &&
				!sharedPath &&
				!proofPath &&
				path !== "/api/v1/hello" &&
				path !== "/api/v1/share-links/redeem",
		);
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
							(c.req.query("raw") === "1" &&
								/^\/api\/v1\/agents\/[^/]+\/files\/content$/.test(path)) ||
							/^\/api\/v1\/hitl\/[^/]+\/visual$/.test(path) ||
							/^\/api\/plugins\/[a-z][a-z0-9-]{0,63}\/events$/.test(path) ||
							/^\/api\/plugins\/[a-z][a-z0-9-]{0,63}\/web(\/|$)/.test(path) ||
							/^\/api\/plugins\/ports\/proxy\/[^/]+(\/|$)/.test(path) ||
							/^\/api\/plugins\/artifacts\/frame\/[^/]+\/[^/]+$/.test(path) ||
							/^\/api\/plugins\/web\/(themes|assets)(\/|$)/.test(path))))) ||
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
	app.use("/api/*", (c, next) => {
		if (c.req.method === "PUT" && ATTACHMENT_PUT.test(c.req.path))
			return next();
		const override = deps.pluginMaxBodyBytes?.(c.req.path);
		if (override !== undefined) {
			return bodyLimit({
				maxSize: override,
				onError: (ctx) =>
					ctx.json(
						{
							error: {
								code: "too_large",
								message: "request body is too large",
							},
						},
						413,
					),
			})(c, next);
		}
		return jsonLimit(c, next);
	});

	app.onError((err, c) => {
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
