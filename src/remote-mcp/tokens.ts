import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { sha256hex } from "../canonical.ts";
import { daemonLog } from "../log.ts";
import { fail } from "../rpc.ts";
import type { Store } from "../store.ts";
import type { DeliveredMessage } from "../types.ts";

export const REMOTE_MCP_HARNESSES = [
	"grok-bot",
	"claude-duet",
	"chatgpt-dot",
	"muse-agent",
	"gemini-agent",
	"cloud-mcp",
] as const;
export type RemoteMcpHarness = (typeof REMOTE_MCP_HARNESSES)[number];

const META_KEY = "remote-mcp:tokens";
const TOKEN_PREFIX = "pmcp_";
const REFRESH_PREFIX = "pmcr_";
const TOUCH_INTERVAL_MS = 60_000;
const WEBHOOK_TIMEOUT_MS = 5_000;
export const OAUTH_ACCESS_TTL_MS = 24 * 60 * 60_000;
export const OAUTH_REFRESH_TTL_MS = 30 * 24 * 60 * 60_000;
const NAME_RE = /^[a-z0-9][a-z0-9._-]{0,47}$/i;
const TAG_RE = /^[a-z0-9][a-z0-9:._-]{0,47}$/i;

export interface RemoteMcpTokenRecord {
	id: string;
	name: string;
	harness: RemoteMcpHarness;
	hash: string;
	refreshHash?: string;
	expiresAt?: number | null;
	refreshExpiresAt?: number | null;
	clientId?: string;
	tags: string[];
	allowManage: boolean;
	allowInspectFiles: boolean;
	webhookUrl?: string;
	webhookSecret?: string;
	createdAt: number;
	lastUsedAt: number | null;
}

export interface RedactedRemoteMcpToken {
	id: string;
	name: string;
	harness: RemoteMcpHarness;
	tags: string[];
	allowManage: boolean;
	allowInspectFiles: boolean;
	hasWebhook: boolean;
	webhookHost?: string;
	oauth: boolean;
	expiresAt: number | null;
	createdAt: number;
	lastUsedAt: number | null;
}

export interface CreateRemoteMcpTokenInput {
	name: string;
	harness?: string;
	tags?: string[];
	allowManage?: boolean;
	allowInspectFiles?: boolean;
	webhookUrl?: string;
	webhookSecret?: string;
}

export interface ValidatedTokenSpec {
	name: string;
	harness: RemoteMcpHarness;
	tags: string[];
	allowManage: boolean;
	allowInspectFiles: boolean;
	webhookUrl?: string;
	webhookSecret?: string;
}

export function isPrivateIp(address: string): boolean {
	const raw = address.toLowerCase();
	const family = isIP(raw);
	if (family === 4) {
		const parts = raw.split(".").map(Number);
		if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n)))
			return true;
		const [a, b] = parts as [number, number, number, number];
		if (a === 0 || a === 10 || a === 127) return true;
		if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT 100.64.0.0/10
		if (a === 169 && b === 254) return true; // link-local
		if (a === 172 && b >= 16 && b <= 31) return true;
		if (a === 192 && b === 168) return true;
		if (a >= 224) return true; // multicast / reserved
		return false;
	}
	if (family === 6) {
		if (raw === "::" || raw === "::1") return true;
		const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(raw);
		if (mapped) return isPrivateIp(mapped[1]!);
		// Unique local fc00::/7 or link-local fe80::/10 or multicast ff00::/8
		const first = raw.split(":")[0] || "0";
		const value = Number.parseInt(first, 16);
		if (!Number.isFinite(value)) return true;
		if ((value & 0xfe00) === 0xfc00) return true;
		if ((value & 0xffc0) === 0xfe80) return true;
		if ((value & 0xff00) === 0xff00) return true;
		return false;
	}
	return true;
}

export function validateWebhookUrl(raw: string): URL {
	let url: URL;
	try {
		url = new URL(raw);
	} catch {
		fail("bad_request", "Invalid webhook URL");
	}
	if (url.protocol !== "https:")
		fail("bad_request", "Webhook URL must use https://");
	if (url.username || url.password)
		fail("bad_request", "Webhook URL must not include credentials");
	const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, "");
	if (!host) fail("bad_request", "Webhook URL must have a hostname");
	if (
		host === "localhost" ||
		host.endsWith(".localhost") ||
		host.endsWith(".local") ||
		host.endsWith(".internal")
	)
		fail("bad_request", "Webhook URL host cannot be local or internal");
	if (isIP(host)) fail("bad_request", "Webhook URL must use a domain name");
	return url;
}

export function validateTokenInput(
	input: CreateRemoteMcpTokenInput,
): ValidatedTokenSpec {
	const name = input.name.trim();
	if (!NAME_RE.test(name))
		fail(
			"bad_request",
			"Token name must be 1-48 alphanumeric, dot, underscore, or hyphen characters",
		);
	const harnessRaw = (input.harness ?? "cloud-mcp").trim();
	if (!(REMOTE_MCP_HARNESSES as readonly string[]).includes(harnessRaw))
		fail(
			"bad_request",
			`Harness must be one of: ${REMOTE_MCP_HARNESSES.join(", ")}`,
		);
	const harness = harnessRaw as RemoteMcpHarness;
	const tags = (input.tags ?? [])
		.map((t) => t.trim())
		.filter(Boolean)
		.slice(0, 12);
	for (const tag of tags) {
		if (!TAG_RE.test(tag)) fail("bad_request", `Invalid tag "${tag}"`);
	}
	let webhookUrl: string | undefined;
	if (input.webhookUrl?.trim()) {
		webhookUrl = validateWebhookUrl(input.webhookUrl.trim()).toString();
	}
	const webhookSecret = input.webhookSecret?.trim() || undefined;
	return {
		name,
		harness,
		tags,
		allowManage: input.allowManage === true,
		allowInspectFiles: input.allowInspectFiles === true,
		...(webhookUrl ? { webhookUrl } : {}),
		...(webhookSecret ? { webhookSecret } : {}),
	};
}

export function redactToken(
	record: RemoteMcpTokenRecord,
): RedactedRemoteMcpToken {
	let webhookHost: string | undefined;
	if (record.webhookUrl) {
		try {
			webhookHost = new URL(record.webhookUrl).hostname;
		} catch {}
	}
	return {
		id: record.id,
		name: record.name,
		harness: record.harness,
		tags: [...record.tags],
		allowManage: record.allowManage,
		allowInspectFiles: record.allowInspectFiles,
		hasWebhook: Boolean(record.webhookUrl),
		...(webhookHost ? { webhookHost } : {}),
		oauth: Boolean(record.clientId),
		expiresAt: record.expiresAt ?? null,
		createdAt: record.createdAt,
		lastUsedAt: record.lastUsedAt,
	};
}

export function hashesEqual(a: string, b: string): boolean {
	if (a.length !== b.length) return false;
	return timingSafeEqual(Buffer.from(a, "utf8"), Buffer.from(b, "utf8"));
}

export function signStandardWebhook(
	secret: string,
	id: string,
	timestamp: string,
	body: string,
): string {
	const raw = secret.startsWith("whsec_") ? secret.slice(6) : secret;
	const key = Buffer.from(raw, "base64");
	const sig = createHmac("sha256", key)
		.update(`${id}.${timestamp}.${body}`)
		.digest("base64");
	return `v1,${sig}`;
}

export interface IssuedOAuthTokens {
	record: RedactedRemoteMcpToken;
	accessToken: string;
	refreshToken: string;
	expiresIn: number;
}

export interface PairedOAuthTokens extends IssuedOAuthTokens {
	/** Records this pairing replaced. Their sessions keep the old permissions. */
	replacedIds: string[];
}

export class RemoteMcpTokenStore {
	private readonly store: Pick<Store, "metaGet" | "metaSet">;

	constructor(store: Pick<Store, "metaGet" | "metaSet">) {
		this.store = store;
	}

	private readAll(): RemoteMcpTokenRecord[] {
		const raw = this.store.metaGet(META_KEY);
		if (!raw) return [];
		try {
			const parsed = JSON.parse(raw) as unknown;
			return Array.isArray(parsed) ? (parsed as RemoteMcpTokenRecord[]) : [];
		} catch {
			return [];
		}
	}

	private writeAll(records: RemoteMcpTokenRecord[]) {
		this.store.metaSet(META_KEY, JSON.stringify(records));
	}

	create(input: CreateRemoteMcpTokenInput): {
		record: RedactedRemoteMcpToken;
		token: string;
	} {
		const spec = validateTokenInput(input);
		const all = this.readAll();
		if (all.some((r) => r.name.toLowerCase() === spec.name.toLowerCase()))
			fail(
				"conflict",
				`A Remote MCP token named "${spec.name}" already exists`,
			);
		const token = `${TOKEN_PREFIX}${randomBytes(32).toString("base64url")}`;
		const record: RemoteMcpTokenRecord = {
			id: randomBytes(6).toString("hex"),
			...spec,
			hash: sha256hex(token),
			expiresAt: null,
			refreshExpiresAt: null,
			createdAt: Date.now(),
			lastUsedAt: null,
		};
		this.writeAll([...all, record]);
		return { record: redactToken(record), token };
	}

	createOAuthToken(
		input: CreateRemoteMcpTokenInput,
		clientId: string,
	): PairedOAuthTokens {
		const spec = validateTokenInput(input);
		const now = Date.now();
		const accessToken = `${TOKEN_PREFIX}${randomBytes(32).toString("base64url")}`;
		const refreshToken = `${REFRESH_PREFIX}${randomBytes(32).toString("base64url")}`;
		const all = this.readAll();
		const existing = all.find(
			(r) =>
				r.name.toLowerCase() === spec.name.toLowerCase() &&
				r.clientId === clientId,
		);
		const record: RemoteMcpTokenRecord = {
			id: existing?.id ?? randomBytes(6).toString("hex"),
			...spec,
			hash: sha256hex(accessToken),
			refreshHash: sha256hex(refreshToken),
			expiresAt: now + OAUTH_ACCESS_TTL_MS,
			refreshExpiresAt: now + OAUTH_REFRESH_TTL_MS,
			clientId,
			createdAt: existing?.createdAt ?? now,
			lastUsedAt: now,
		};
		const replaced = existing
			? [existing]
			: all.filter((r) => r.name.toLowerCase() === spec.name.toLowerCase());
		const next = existing
			? all.map((r) => (r.id === existing.id ? record : r))
			: [...all.filter((r) => !replaced.includes(r)), record];
		this.writeAll(next);
		return {
			replacedIds: replaced.map((r) => r.id),
			record: redactToken(record),
			accessToken,
			refreshToken,
			expiresIn: Math.floor(OAUTH_ACCESS_TTL_MS / 1000),
		};
	}

	rotateRefreshToken(
		refreshToken: string,
		clientId: string,
	): IssuedOAuthTokens | null {
		if (!refreshToken.startsWith(REFRESH_PREFIX)) return null;
		const candidate = sha256hex(refreshToken);
		const all = this.readAll();
		let found: RemoteMcpTokenRecord | null = null;
		for (const record of all) {
			if (record.refreshHash && hashesEqual(record.refreshHash, candidate)) {
				found = record;
			}
		}
		if (!found) return null;
		const now = Date.now();
		if (found.clientId !== clientId) return null;
		if (found.refreshExpiresAt != null && now >= found.refreshExpiresAt)
			return null;
		const accessToken = `${TOKEN_PREFIX}${randomBytes(32).toString("base64url")}`;
		const nextRefresh = `${REFRESH_PREFIX}${randomBytes(32).toString("base64url")}`;
		const updated: RemoteMcpTokenRecord = {
			...found,
			hash: sha256hex(accessToken),
			refreshHash: sha256hex(nextRefresh),
			expiresAt: now + OAUTH_ACCESS_TTL_MS,
			refreshExpiresAt: now + OAUTH_REFRESH_TTL_MS,
			lastUsedAt: now,
		};
		this.writeAll(all.map((r) => (r.id === found!.id ? updated : r)));
		return {
			record: redactToken(updated),
			accessToken,
			refreshToken: nextRefresh,
			expiresIn: Math.floor(OAUTH_ACCESS_TTL_MS / 1000),
		};
	}

	/** Tokens in use that have a webhook and can still get access. */
	webhookPeers(now = Date.now()): RemoteMcpTokenRecord[] {
		return this.readAll().filter((r) => {
			const until = r.refreshExpiresAt ?? r.expiresAt;
			return (
				r.webhookUrl && r.lastUsedAt !== null && (until == null || now < until)
			);
		});
	}

	list(): RedactedRemoteMcpToken[] {
		return this.readAll().map(redactToken);
	}

	revoke(idOrName: string): string | null {
		const target = idOrName.trim();
		if (!target) return null;
		const all = this.readAll();
		const match = all.find(
			(r) => r.id === target || r.name.toLowerCase() === target.toLowerCase(),
		);
		if (!match) return null;
		this.writeAll(all.filter((r) => r.id !== match.id));
		return match.id;
	}

	authenticate(bearer: string): RemoteMcpTokenRecord | null {
		if (!bearer.startsWith(TOKEN_PREFIX)) return null;
		const candidate = sha256hex(bearer);
		const all = this.readAll();
		let found: RemoteMcpTokenRecord | null = null;
		for (const record of all) {
			if (hashesEqual(record.hash, candidate)) found = record;
		}
		if (!found) return null;
		const now = Date.now();
		if (found.expiresAt != null && now >= found.expiresAt) return null;
		if (
			found.lastUsedAt === null ||
			now - found.lastUsedAt >= TOUCH_INTERVAL_MS
		) {
			found.lastUsedAt = now;
			this.writeAll(
				all.map((r) => (r.id === found!.id ? { ...r, lastUsedAt: now } : r)),
			);
		}
		return found;
	}
}

export async function deliverWebhookWake(
	record: Pick<RemoteMcpTokenRecord, "id" | "webhookUrl" | "webhookSecret">,
	msg: DeliveredMessage,
): Promise<boolean> {
	if (!record.webhookUrl) return false;
	try {
		const url = validateWebhookUrl(record.webhookUrl);
		const addresses = await lookup(url.hostname, { all: true });
		if (!addresses.length || addresses.some((a) => isPrivateIp(a.address))) {
			daemonLog(
				`remote-mcp webhook blocked for token ${record.id}: resolved to private or empty address`,
			);
			return false;
		}
		const body = JSON.stringify({
			event: "pulsar.message",
			messageId: msg.id,
			from: msg.from,
			text: msg.body.slice(0, 4000),
			priority: msg.priority,
			sentAt: msg.createdAt,
		});
		const headers: Record<string, string> = {
			"Content-Type": "application/json",
		};
		if (record.webhookSecret?.startsWith("whsec_")) {
			const id = `msg_${sha256hex(`${record.id}:${msg.id}`).slice(0, 32)}`;
			const timestamp = String(Math.floor(Date.now() / 1000));
			headers["webhook-id"] = id;
			headers["webhook-timestamp"] = timestamp;
			headers["webhook-signature"] = signStandardWebhook(
				record.webhookSecret,
				id,
				timestamp,
				body,
			);
		} else if (record.webhookSecret) {
			headers.Authorization = `Bearer ${record.webhookSecret}`;
		}
		const response = await fetch(url.toString(), {
			method: "POST",
			headers,
			body,
			redirect: "error",
			signal: AbortSignal.timeout(WEBHOOK_TIMEOUT_MS),
		});
		await response.body?.cancel();
		if (!response.ok) {
			daemonLog(
				`remote-mcp webhook for token ${record.id} returned HTTP ${response.status}`,
			);
			return false;
		}
		return true;
	} catch (e) {
		daemonLog(
			`remote-mcp webhook for token ${record.id} failed: ${(e as Error).message}`,
		);
		return false;
	}
}
