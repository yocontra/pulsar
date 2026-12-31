import { randomBytes } from "node:crypto";
import type { PluginPrincipal } from "../../../plugin-sdk.ts";

export type PortVisibility = "owner" | "team";
export type LoopbackHost = "127.0.0.1" | "::1";

export interface PortsConfig {
	readonly allowPrivilegedPorts?: boolean;
	readonly ownerLogin?: string;
}

export interface PortForward {
	readonly id: string;
	readonly host: LoopbackHost;
	readonly port: number;
	label: string;
	visibility: PortVisibility;
	readonly owner: string | null;
	readonly createdAt: number;
	readonly proxyPath: string;
}

export class PortValidationError extends Error {
	readonly code: string;
	readonly status: number;

	constructor(message: string, code = "invalid_target", status = 400) {
		super(message);
		this.name = "PortValidationError";
		this.code = code;
		this.status = status;
	}
}

const HOP_BY_HOP_HEADERS = new Set([
	"connection",
	"keep-alive",
	"proxy-authenticate",
	"proxy-authorization",
	"te",
	"trailer",
	"transfer-encoding",
	"upgrade",
]);

const STRIPPED_REQUEST_HEADERS = new Set([
	...HOP_BY_HOP_HEADERS,
	"host",
	"cookie",
	"authorization",
	"x-pulsar",
	"x-forwarded-for",
	"x-forwarded-host",
	"x-forwarded-proto",
	"forwarded",
]);

const STRIPPED_RESPONSE_HEADERS = new Set([
	...HOP_BY_HOP_HEADERS,
	"set-cookie",
	"content-security-policy",
	"content-security-policy-report-only",
	"clear-site-data",
	"strict-transport-security",
	"x-frame-options",
]);

/** Parse and validate a strictly loopback host literal. */
export function parseLoopbackHost(raw: unknown): LoopbackHost {
	if (raw === undefined || raw === null || raw === "") return "127.0.0.1";
	if (typeof raw !== "string") {
		throw new PortValidationError("host must be a string", "invalid_host", 400);
	}
	const trimmed = raw.trim();
	if (trimmed.includes("@")) {
		throw new PortValidationError(
			"URL userinfo is not allowed in host",
			"invalid_host",
			400,
		);
	}
	if (trimmed.includes("%")) {
		throw new PortValidationError(
			"IPv6 zone identifiers are not allowed",
			"invalid_host",
			400,
		);
	}
	if (trimmed === "127.0.0.1") return "127.0.0.1";
	if (trimmed === "::1" || trimmed === "[::1]") return "::1";
	throw new PortValidationError(
		`non-loopback host "${trimmed}" is forbidden; only 127.0.0.1 and ::1 are allowed`,
		"ssrf_blocked",
		403,
	);
}

/** Parse and validate a target TCP port number. */
export function parseTargetPort(
	raw: unknown,
	config: PortsConfig = {},
): number {
	const num =
		typeof raw === "number"
			? raw
			: typeof raw === "string" && /^\d+$/.test(raw.trim())
				? Number(raw.trim())
				: Number.NaN;
	if (!Number.isInteger(num) || num < 1 || num > 65535) {
		throw new PortValidationError(
			"port must be an integer between 1 and 65535",
			"invalid_port",
			400,
		);
	}
	if (num < 1024 && !config.allowPrivilegedPorts) {
		throw new PortValidationError(
			`privileged port ${num} is blocked (must be >= 1024 unless allowPrivilegedPorts is enabled)`,
			"privileged_port",
			403,
		);
	}
	return num;
}

/** Validate visibility value. */
export function parseVisibility(raw: unknown): PortVisibility {
	if (raw === undefined || raw === null || raw === "") return "owner";
	if (raw === "owner" || raw === "team") return raw;
	throw new PortValidationError(
		'visibility must be "owner" or "team"',
		"invalid_visibility",
		400,
	);
}

/** True only for a terminal or session-verified human operator. */
export function isVerifiedOperator(principal: PluginPrincipal): boolean {
	return (
		principal.kind === "terminal" ||
		(principal.kind === "human" && principal.verified === true)
	);
}

/**
 * Determine whether a principal represents the daemon/pool owner rather than
 * a non-owner tailnet teammate.
 */
export function isOwnerPrincipal(
	principal: PluginPrincipal,
	ownerLogin?: string | null,
): boolean {
	if (principal.kind === "terminal") return true;
	if (principal.kind !== "human") return false;
	if (ownerLogin) return principal.login === ownerLogin;
	return false;
}

/** True when `principal` can read/proxy `forward`. */
export function canAccessForward(
	forward: PortForward,
	principal: PluginPrincipal,
	ownerLogin?: string | null,
): boolean {
	if (forward.visibility === "team") return true;
	if (principal.kind === "terminal") return true;
	if (principal.kind === "agent") {
		return forward.owner === `agent:${principal.agentId}`;
	}
	if (principal.kind === "human") {
		if (forward.owner !== null) {
			return (
				principal.login === forward.owner ||
				(ownerLogin ? principal.login === ownerLogin : false)
			);
		}
		return isOwnerPrincipal(principal, ownerLogin);
	}
	return false;
}

/** True when `principal` can close or mutate `forward`. */
export function canManageForward(
	forward: PortForward,
	principal: PluginPrincipal,
	ownerLogin?: string | null,
): boolean {
	if (principal.kind === "terminal") return true;
	if (principal.kind === "agent") {
		return forward.owner === `agent:${principal.agentId}`;
	}
	if (principal.kind === "human") {
		if (forward.owner !== null) {
			return (
				principal.login === forward.owner ||
				(ownerLogin ? principal.login === ownerLogin : false)
			);
		}
		return isOwnerPrincipal(principal, ownerLogin);
	}
	return false;
}

/** Format a canonical loopback origin URL. */
export function loopbackOrigin(host: LoopbackHost, port: number): string {
	return host === "::1" ? `http://[::1]:${port}` : `http://127.0.0.1:${port}`;
}

/** Validate an arbitrary URL strictly matches the forward's loopback origin. */
export function assertLoopbackTargetUrl(
	rawUrl: string,
	expectedHost: LoopbackHost,
	expectedPort: number,
): URL {
	if (
		rawUrl.includes("\0") ||
		rawUrl.includes("\r") ||
		rawUrl.includes("\n") ||
		rawUrl.includes("\\")
	) {
		throw new PortValidationError(
			"target URL contains forbidden characters",
			"ssrf_blocked",
			403,
		);
	}
	// Reject userinfo or zone identifiers in the authority component before parsing.
	const schemeEnd = rawUrl.indexOf("://");
	if (schemeEnd >= 0) {
		const rest = rawUrl.slice(schemeEnd + 3);
		const pathStart = rest.search(/[/?#]/);
		const authority = pathStart >= 0 ? rest.slice(0, pathStart) : rest;
		if (authority.includes("@")) {
			throw new PortValidationError(
				"URL userinfo is forbidden",
				"ssrf_blocked",
				403,
			);
		}
		if (authority.includes("%")) {
			throw new PortValidationError(
				"IPv6 zone identifiers are forbidden",
				"ssrf_blocked",
				403,
			);
		}
	}

	let parsed: URL;
	try {
		parsed = new URL(rawUrl);
	} catch {
		throw new PortValidationError("invalid target URL", "invalid_url", 400);
	}

	const expectedHostname = expectedHost === "::1" ? "[::1]" : "127.0.0.1";
	if (parsed.protocol !== "http:") {
		throw new PortValidationError(
			`non-http protocol "${parsed.protocol}" is forbidden`,
			"ssrf_blocked",
			403,
		);
	}
	if (parsed.username !== "" || parsed.password !== "") {
		throw new PortValidationError(
			"URL userinfo is forbidden",
			"ssrf_blocked",
			403,
		);
	}
	if (parsed.hostname !== expectedHostname) {
		throw new PortValidationError(
			`target host "${parsed.hostname}" does not match allowed loopback host "${expectedHostname}"`,
			"ssrf_blocked",
			403,
		);
	}
	// The URL parser removes the default port of http.
	if ((parsed.port || "80") !== String(expectedPort)) {
		throw new PortValidationError(
			`target port "${parsed.port}" does not match allowed forward port "${expectedPort}"`,
			"ssrf_blocked",
			403,
		);
	}
	if (parsed.hostname.includes("%")) {
		throw new PortValidationError(
			"IPv6 zone identifiers are forbidden",
			"ssrf_blocked",
			403,
		);
	}
	return parsed;
}

/** Build the upstream loopback URL for a proxied request path. */
export function buildUpstreamUrl(
	forward: PortForward,
	subPath: string,
	search: string,
): URL {
	if (
		subPath.startsWith("//") ||
		subPath.includes("\\") ||
		subPath.includes("\0") ||
		subPath.includes("\r") ||
		subPath.includes("\n")
	) {
		throw new PortValidationError(
			"invalid proxy request path",
			"ssrf_blocked",
			403,
		);
	}
	const path = subPath.startsWith("/") ? subPath : `/${subPath}`;
	const origin = loopbackOrigin(forward.host, forward.port);
	return assertLoopbackTargetUrl(
		`${origin}${path}${search}`,
		forward.host,
		forward.port,
	);
}

/** Strip hop-by-hop and Pulsar auth/session headers before forwarding upstream. */
export function stripUpstreamRequestHeaders(src: Headers): Headers {
	const out = new Headers();
	const connectionTokens = new Set<string>();
	const conn = src.get("connection");
	if (conn) {
		for (const tok of conn.split(",")) {
			const clean = tok.trim().toLowerCase();
			if (clean) connectionTokens.add(clean);
		}
	}
	for (const [key, value] of src.entries()) {
		const lower = key.toLowerCase();
		if (STRIPPED_REQUEST_HEADERS.has(lower)) continue;
		if (connectionTokens.has(lower)) continue;
		if (lower.startsWith("x-pulsar-")) continue;
		out.append(key, value);
	}
	return out;
}

/** Strip hop-by-hop headers from an upstream response before returning to caller. */
export function stripUpstreamResponseHeaders(src: Headers): Headers {
	const connectionTokens = new Set<string>();
	const conn = src.get("connection");
	if (conn) {
		for (const tok of conn.split(",")) {
			const clean = tok.trim().toLowerCase();
			if (clean) connectionTokens.add(clean);
		}
	}
	const res = new Headers();
	const hadEncoding = src.has("content-encoding");
	for (const [key, value] of src.entries()) {
		const lower = key.toLowerCase();
		if (STRIPPED_RESPONSE_HEADERS.has(lower)) continue;
		if (connectionTokens.has(lower)) continue;
		// fetch() decompresses encoded bodies transparently.
		if (
			hadEncoding &&
			(lower === "content-encoding" || lower === "content-length")
		)
			continue;
		res.append(key, value);
	}
	return res;
}

export class PortForwardRegistry {
	private readonly forwards = new Map<string, PortForward>();
	private readonly inFlight = new Set<AbortController>();
	private config: PortsConfig;

	constructor(config: PortsConfig = {}) {
		this.config = { ...config };
	}

	setConfig(config: PortsConfig) {
		this.config = { ...config };
	}

	open(
		input: {
			port?: unknown;
			label?: unknown;
			host?: unknown;
			visibility?: unknown;
		},
		principal: PluginPrincipal,
		ownerLogin?: string | null,
	): PortForward {
		const visibility = parseVisibility(input.visibility);
		if (visibility === "team" && !isVerifiedOperator(principal)) {
			throw new PortValidationError(
				"opening a team-visible port forward requires a verified operator",
				"forbidden",
				403,
			);
		}
		if (
			principal.kind === "human" &&
			!isOwnerPrincipal(principal, ownerLogin)
		) {
			throw new PortValidationError(
				"only the owner or operator may open port forwards",
				"forbidden",
				403,
			);
		}
		if (principal.kind === "peer") {
			throw new PortValidationError(
				"peers may not open port forwards",
				"forbidden",
				403,
			);
		}
		const host = parseLoopbackHost(input.host);
		const port = parseTargetPort(input.port, this.config);
		const id = randomBytes(6).toString("hex");
		const label =
			typeof input.label === "string" && input.label.trim()
				? input.label.trim().slice(0, 80)
				: `localhost:${port}`;
		const owner =
			principal.kind === "agent"
				? `agent:${principal.agentId}`
				: principal.kind === "human"
					? principal.login
					: (ownerLogin ?? null);
		const forward: PortForward = {
			id,
			host,
			port,
			label,
			visibility,
			owner,
			createdAt: Date.now(),
			proxyPath: `/api/plugins/ports/proxy/${id}/`,
		};
		this.forwards.set(id, forward);
		return { ...forward };
	}

	get(id: string): PortForward | undefined {
		return this.forwards.get(id);
	}

	list(principal: PluginPrincipal, ownerLogin?: string | null): PortForward[] {
		const out: PortForward[] = [];
		for (const fwd of this.forwards.values()) {
			if (canAccessForward(fwd, principal, ownerLogin)) {
				out.push({ ...fwd });
			}
		}
		return out.sort((a, b) => a.createdAt - b.createdAt);
	}

	update(
		id: string,
		patch: { visibility?: unknown; label?: unknown },
		principal: PluginPrincipal,
		ownerLogin?: string | null,
	): PortForward {
		const fwd = this.forwards.get(id);
		if (!fwd) {
			throw new PortValidationError(
				`port forward "${id}" not found`,
				"not_found",
				404,
			);
		}
		if (!canManageForward(fwd, principal, ownerLogin)) {
			throw new PortValidationError(
				"only the forward owner may modify it",
				"forbidden",
				403,
			);
		}
		if (patch.label !== undefined && typeof patch.label === "string") {
			const trimmed = patch.label.trim();
			if (trimmed) fwd.label = trimmed.slice(0, 80);
		}
		if (patch.visibility !== undefined) {
			const nextVis = parseVisibility(patch.visibility);
			if (nextVis === "team" && !isVerifiedOperator(principal)) {
				throw new PortValidationError(
					"changing forward visibility to team requires a verified operator",
					"forbidden",
					403,
				);
			}
			fwd.visibility = nextVis;
		}
		return { ...fwd };
	}

	close(
		id: string,
		principal: PluginPrincipal,
		ownerLogin?: string | null,
	): PortForward {
		const fwd = this.forwards.get(id);
		if (!fwd) {
			throw new PortValidationError(
				`port forward "${id}" not found`,
				"not_found",
				404,
			);
		}
		if (!canManageForward(fwd, principal, ownerLogin)) {
			throw new PortValidationError(
				"only the forward owner may close it",
				"forbidden",
				403,
			);
		}
		this.forwards.delete(id);
		return { ...fwd };
	}

	async proxy(
		req: Request,
		id: string,
		subPath: string,
		search: string,
		principal: PluginPrincipal,
		ownerLogin?: string | null,
	): Promise<Response> {
		const fwd = this.forwards.get(id);
		if (!fwd) {
			return Response.json(
				{
					error: {
						code: "not_found",
						message: `port forward "${id}" not found`,
					},
				},
				{ status: 404 },
			);
		}
		if (!canAccessForward(fwd, principal, ownerLogin)) {
			return Response.json(
				{
					error: {
						code: "forbidden",
						message: "this port forward is private to the owner",
					},
				},
				{ status: 403 },
			);
		}

		let target: URL;
		try {
			target = buildUpstreamUrl(fwd, subPath, search);
		} catch (err) {
			const status = err instanceof PortValidationError ? err.status : 400;
			const code =
				err instanceof PortValidationError ? err.code : "ssrf_blocked";
			return Response.json(
				{
					error: {
						code,
						message: err instanceof Error ? err.message : String(err),
					},
				},
				{ status },
			);
		}

		const headers = stripUpstreamRequestHeaders(req.headers);
		const ac = new AbortController();
		const onAbort = () => ac.abort();
		req.signal.addEventListener("abort", onAbort, { once: true });
		this.inFlight.add(ac);
		const done = () => {
			req.signal.removeEventListener("abort", onAbort);
			this.inFlight.delete(ac);
		};
		let streams = false;

		try {
			const method = req.method.toUpperCase();
			const init: RequestInit = {
				method,
				headers,
				redirect: "manual",
				signal: ac.signal,
			};
			if (method !== "GET" && method !== "HEAD") {
				init.body = await req.arrayBuffer();
			}
			const upstream = await fetch(target.toString(), init);
			const resHeaders = stripUpstreamResponseHeaders(upstream.headers);

			const location = upstream.headers.get("location");
			if (upstream.status >= 300 && upstream.status < 400 && location) {
				let resolved: URL;
				try {
					const abs = new URL(location, target).toString();
					resolved = assertLoopbackTargetUrl(abs, fwd.host, fwd.port);
				} catch (err) {
					return Response.json(
						{
							error: {
								code: "redirect_blocked",
								message: `upstream redirect blocked: ${err instanceof Error ? err.message : String(err)}`,
							},
						},
						{ status: 502 },
					);
				}
				resHeaders.set(
					"location",
					`/api/plugins/ports/proxy/${fwd.id}${resolved.pathname}${resolved.search}${resolved.hash}`,
				);
			}

			let body: ReadableStream<Uint8Array> | null = null;
			if (upstream.body) {
				// The request stays in flight until its body ends.
				streams = true;
				const reader = upstream.body.getReader();
				body = new ReadableStream<Uint8Array>({
					async pull(controller) {
						try {
							const chunk = await reader.read();
							if (!chunk.done) return controller.enqueue(chunk.value);
							done();
							controller.close();
						} catch (err) {
							done();
							controller.error(err);
						}
					},
					async cancel(reason) {
						done();
						await reader.cancel(reason).catch(() => {});
						ac.abort();
					},
				});
			}
			return new Response(body, {
				status: upstream.status,
				statusText: upstream.statusText,
				headers: resHeaders,
			});
		} catch (err) {
			return Response.json(
				{
					error: {
						code: "bad_gateway",
						message: `upstream loopback error: ${err instanceof Error ? err.message : String(err)}`,
					},
				},
				{ status: 502 },
			);
		} finally {
			if (!streams) done();
		}
	}

	clear() {
		this.forwards.clear();
		for (const ac of this.inFlight) {
			ac.abort();
		}
		this.inFlight.clear();
	}
}
