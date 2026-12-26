import { createHash, randomBytes } from "node:crypto";
import { isIP } from "node:net";
import { sha256hex } from "../canonical.ts";
import { fail } from "../rpc.ts";
import type { Store } from "../store.ts";
import {
	type CreateRemoteMcpTokenInput,
	hashesEqual,
	type ValidatedTokenSpec,
	validateTokenInput,
} from "./tokens.ts";

const PAIRINGS_KEY = "remote-mcp:oauth-pairings";
const CLIENTS_KEY = "remote-mcp:oauth-clients";
const CODES_KEY = "remote-mcp:oauth-codes";

const PAIRING_TTL_MS = 10 * 60_000;
const AUTH_CODE_TTL_MS = 60_000;
const MAX_PAIRINGS = 32;
const MAX_CLIENTS = 64;
const MAX_CODES = 64;
const PAIRING_ALPHABET = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ";

interface StoredPairing {
	id: string;
	hash: string;
	spec: ValidatedTokenSpec;
	createdAt: number;
	expiresAt: number;
}

export interface OAuthClientRecord {
	clientId: string;
	clientName: string;
	redirectUris: string[];
	tokenEndpointAuthMethod: string;
	createdAt: number;
}

interface StoredAuthCode {
	hash: string;
	clientId: string;
	redirectUri: string;
	codeChallenge: string;
	resource: string;
	spec: ValidatedTokenSpec;
	expiresAt: number;
}

export interface CreatedPairing {
	id: string;
	code: string;
	name: string;
	harness: string;
	expiresAt: number;
}

function normalizePairingCode(raw: string): string {
	return raw.replace(/[\s-]+/g, "").toUpperCase();
}

function generatePairingCode(): string {
	const bytes = randomBytes(12);
	let chars = "";
	for (let i = 0; i < 12; i++) {
		chars += PAIRING_ALPHABET[bytes[i]! % PAIRING_ALPHABET.length];
	}
	return `${chars.slice(0, 4)}-${chars.slice(4, 8)}-${chars.slice(8, 12)}`;
}

function isValidRedirectUri(raw: unknown): raw is string {
	if (typeof raw !== "string" || raw.length > 2048) return false;
	try {
		const url = new URL(raw);
		if (url.username || url.password) return false;
		if (url.protocol === "https:") return Boolean(url.hostname);
		if (
			url.protocol === "http:" &&
			(url.hostname === "127.0.0.1" || url.hostname === "localhost")
		) {
			return true;
		}
		return false;
	} catch {
		return false;
	}
}

function isValidCimdClientId(raw: string): boolean {
	if (raw.length > 2048) return false;
	try {
		const url = new URL(raw);
		if (url.protocol !== "https:" || url.username || url.password) return false;
		const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, "");
		if (
			!host ||
			host === "localhost" ||
			host.endsWith(".localhost") ||
			host.endsWith(".local") ||
			host.endsWith(".internal") ||
			isIP(host)
		)
			return false;
		return true;
	} catch {
		return false;
	}
}

function escapeHtml(text: string): string {
	return text
		.replaceAll("&", "&amp;")
		.replaceAll("<", "&lt;")
		.replaceAll(">", "&gt;")
		.replaceAll('"', "&quot;")
		.replaceAll("'", "&#39;");
}

export function externalOrigin(
	reqUrl: string,
	headers: Headers,
	configuredPublicUrl?: string,
): string {
	if (configuredPublicUrl) {
		try {
			return new URL(configuredPublicUrl).origin;
		} catch {}
	}
	const forwardedHost = headers.get("x-forwarded-host")?.split(",")[0]?.trim();
	const host = forwardedHost || headers.get("host")?.trim();
	if (host) {
		const forwardedProto = headers
			.get("x-forwarded-proto")
			?.split(",")[0]
			?.trim()
			.toLowerCase();
		const isLocal = /^(?:127\.0\.0\.1|localhost)(?::\d+)?$/i.test(host);
		const proto =
			forwardedProto === "http" || forwardedProto === "https"
				? forwardedProto
				: isLocal
					? "http"
					: "https";
		return `${proto}://${host}`;
	}
	return new URL(reqUrl).origin;
}

export function renderAuthorizePage(opts: {
	clientName: string;
	redirectHost: string;
	clientId: string;
	redirectUri: string;
	state: string;
	codeChallenge: string;
	codeChallengeMethod: string;
	resource: string;
	scope: string;
	error?: string;
}): string {
	const hidden = (name: string, value: string) =>
		`<input type="hidden" name="${escapeHtml(name)}" value="${escapeHtml(value)}">`;
	const errorBanner = opts.error
		? `<p class="err" role="alert">${escapeHtml(opts.error)}</p>`
		: "";
	return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Connect to Pulsar MCP</title>
<style>
  body{font-family:system-ui,-apple-system,sans-serif;background:#0f1115;color:#eef1f6;display:flex;min-height:100vh;align-items:center;justify-content:center;margin:0;padding:1rem}
  main{width:100%;max-width:26rem;background:#171a21;border:1px solid #2b303c;border-radius:12px;padding:1.5rem}
  h1{font-size:1.15rem;margin:0 0 .5rem}
  p{font-size:.9rem;line-height:1.45;color:#b8c0cf;margin:.5rem 0}
  .err{background:#3a1d22;border:1px solid #8a313f;color:#ffd4dc;padding:.6rem .75rem;border-radius:8px}
  label{display:block;font-size:.85rem;font-weight:600;margin:1rem 0 .35rem}
  input[type=text]{width:100%;box-sizing:border-box;padding:.65rem .75rem;font-size:1rem;letter-spacing:.08em;text-transform:uppercase;background:#0f1115;color:#eef1f6;border:1px solid #3c4354;border-radius:8px}
  button{margin-top:1rem;width:100%;padding:.7rem;border:0;border-radius:8px;background:#4c7dff;color:#fff;font-size:.95rem;font-weight:600;cursor:pointer}
  code{color:#e2e8f0}
</style>
</head>
<body>
<main>
  <h1>Connect <code>${escapeHtml(opts.clientName)}</code> to Pulsar</h1>
  <p>Redirect target: <code>${escapeHtml(opts.redirectHost)}</code></p>
  <p>Run <code>pulsar remote-mcp pair --name &lt;agent&gt; --harness &lt;kind&gt;</code> in a local terminal and enter the 10-minute pairing code below.</p>
  ${errorBanner}
  <form method="post" action="/oauth/authorize">
    ${hidden("client_id", opts.clientId)}
    ${hidden("redirect_uri", opts.redirectUri)}
    ${hidden("state", opts.state)}
    ${hidden("code_challenge", opts.codeChallenge)}
    ${hidden("code_challenge_method", opts.codeChallengeMethod)}
    ${hidden("resource", opts.resource)}
    ${hidden("scope", opts.scope)}
    <label for="pairing_code">Pairing code</label>
    <input id="pairing_code" name="pairing_code" type="text" placeholder="XXXX-XXXX-XXXX" autocomplete="one-time-code" required>
    <button type="submit">Approve connection</button>
  </form>
</main>
</body>
</html>`;
}

export class RemoteMcpOAuthStore {
	private readonly store: Pick<Store, "metaGet" | "metaSet">;

	constructor(store: Pick<Store, "metaGet" | "metaSet">) {
		this.store = store;
	}

	private readList<T>(key: string): T[] {
		const raw = this.store.metaGet(key);
		if (!raw) return [];
		try {
			const parsed = JSON.parse(raw) as unknown;
			return Array.isArray(parsed) ? (parsed as T[]) : [];
		} catch {
			return [];
		}
	}

	private writeList<T>(key: string, items: T[]): void {
		this.store.metaSet(key, JSON.stringify(items));
	}

	createPairing(input: CreateRemoteMcpTokenInput): CreatedPairing {
		const spec = validateTokenInput(input);
		const now = Date.now();
		const code = generatePairingCode();
		const entry: StoredPairing = {
			id: randomBytes(6).toString("hex"),
			hash: sha256hex(normalizePairingCode(code)),
			spec,
			createdAt: now,
			expiresAt: now + PAIRING_TTL_MS,
		};
		const active = this.readList<StoredPairing>(PAIRINGS_KEY).filter(
			(p) => p.expiresAt > now,
		);
		const kept = [...active, entry].slice(-MAX_PAIRINGS);
		this.writeList(PAIRINGS_KEY, kept);
		return {
			id: entry.id,
			code,
			name: spec.name,
			harness: spec.harness,
			expiresAt: entry.expiresAt,
		};
	}

	consumePairing(rawCode: string): ValidatedTokenSpec | null {
		const normalized = normalizePairingCode(rawCode);
		if (normalized.length < 8) return null;
		const candidate = sha256hex(normalized);
		const now = Date.now();
		const all = this.readList<StoredPairing>(PAIRINGS_KEY).filter(
			(p) => p.expiresAt > now,
		);
		let match: StoredPairing | null = null;
		for (const item of all) {
			if (hashesEqual(item.hash, candidate)) match = item;
		}
		if (!match) {
			this.writeList(PAIRINGS_KEY, all);
			return null;
		}
		this.writeList(
			PAIRINGS_KEY,
			all.filter((p) => p.id !== match!.id),
		);
		return match.spec;
	}

	registerClient(raw: unknown): {
		client_id: string;
		client_name: string;
		redirect_uris: string[];
		token_endpoint_auth_method: string;
		grant_types: string[];
		response_types: string[];
	} {
		if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
			fail("bad_request", "Client metadata must be a JSON object");
		}
		const obj = raw as Record<string, unknown>;
		const uris = obj.redirect_uris;
		if (!Array.isArray(uris) || uris.length === 0 || uris.length > 10) {
			fail("bad_request", "redirect_uris must be a non-empty array");
		}
		const redirectUris: string[] = [];
		for (const uri of uris) {
			if (!isValidRedirectUri(uri)) {
				fail("bad_request", "Each redirect_uri must use https://");
			}
			redirectUris.push(uri);
		}
		const clientName =
			typeof obj.client_name === "string" && obj.client_name.trim()
				? obj.client_name.trim().slice(0, 80)
				: "MCP Client";
		const method =
			typeof obj.token_endpoint_auth_method === "string" &&
			obj.token_endpoint_auth_method.trim()
				? obj.token_endpoint_auth_method.trim()
				: "none";
		const record: OAuthClientRecord = {
			clientId: `pmcc_${randomBytes(12).toString("hex")}`,
			clientName,
			redirectUris,
			tokenEndpointAuthMethod:
				method === "client_secret_post" ? method : "none",
			createdAt: Date.now(),
		};
		const existing = this.readList<OAuthClientRecord>(CLIENTS_KEY);
		this.writeList(CLIENTS_KEY, [...existing, record].slice(-MAX_CLIENTS));
		return {
			client_id: record.clientId,
			client_name: record.clientName,
			redirect_uris: record.redirectUris,
			token_endpoint_auth_method: record.tokenEndpointAuthMethod,
			grant_types: ["authorization_code", "refresh_token"],
			response_types: ["code"],
		};
	}

	validateClientRedirect(
		clientId: string,
		redirectUri: string,
	): { clientId: string; clientName: string } | null {
		if (!clientId || !redirectUri) return null;
		const client = this.readList<OAuthClientRecord>(CLIENTS_KEY).find(
			(c) => c.clientId === clientId,
		);
		if (client) {
			if (!client.redirectUris.includes(redirectUri)) return null;
			return { clientId: client.clientId, clientName: client.clientName };
		}
		if (isValidCimdClientId(clientId) && isValidRedirectUri(redirectUri)) {
			try {
				const clientUrl = new URL(clientId);
				const redirectUrl = new URL(redirectUri);
				if (redirectUrl.origin !== clientUrl.origin) return null;
				return { clientId, clientName: clientUrl.hostname };
			} catch {
				return null;
			}
		}
		return null;
	}

	issueAuthCode(opts: {
		clientId: string;
		redirectUri: string;
		codeChallenge: string;
		resource: string;
		spec: ValidatedTokenSpec;
	}): string {
		const code = `pmca_${randomBytes(32).toString("base64url")}`;
		const now = Date.now();
		const entry: StoredAuthCode = {
			hash: sha256hex(code),
			clientId: opts.clientId,
			redirectUri: opts.redirectUri,
			codeChallenge: opts.codeChallenge,
			resource: opts.resource,
			spec: opts.spec,
			expiresAt: now + AUTH_CODE_TTL_MS,
		};
		const active = this.readList<StoredAuthCode>(CODES_KEY).filter(
			(c) => c.expiresAt > now,
		);
		this.writeList(CODES_KEY, [...active, entry].slice(-MAX_CODES));
		return code;
	}

	exchangeAuthCode(opts: {
		code: string;
		clientId: string;
		redirectUri: string;
		codeVerifier: string;
	}): { spec: ValidatedTokenSpec; clientId: string; resource: string } | null {
		if (!opts.code.startsWith("pmca_") || !opts.codeVerifier) return null;
		const candidate = sha256hex(opts.code);
		const now = Date.now();
		const all = this.readList<StoredAuthCode>(CODES_KEY).filter(
			(c) => c.expiresAt > now,
		);
		let match: StoredAuthCode | null = null;
		for (const item of all) {
			if (hashesEqual(item.hash, candidate)) match = item;
		}
		// Always consume the code on attempt (single-use).
		this.writeList(
			CODES_KEY,
			match ? all.filter((c) => !hashesEqual(c.hash, candidate)) : all,
		);
		if (!match) return null;
		if (match.clientId !== opts.clientId) return null;
		if (match.redirectUri !== opts.redirectUri) return null;
		const derived = createHash("sha256")
			.update(opts.codeVerifier)
			.digest("base64url");
		if (!hashesEqual(match.codeChallenge, derived)) return null;
		return {
			spec: match.spec,
			clientId: match.clientId,
			resource: match.resource,
		};
	}
}
