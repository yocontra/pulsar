import { randomBytes, timingSafeEqual } from "node:crypto";
import { sha256hex } from "../canonical.ts";
import type { UserSessionInfo } from "../http/wire.ts";
import { fail } from "../rpc.ts";
import type { Store } from "../store.ts";

export type SessionStore = Pick<
	Store,
	"metaByPrefix" | "metaSet" | "metaDelete"
>;

import { cleanLabel, type Passkeys, type RelyingParty } from "./passkeys.ts";

export const PULSAR_NODE_SESSION_MS = 12 * 3600_000;
export const DEVICE_SESSION_MS = 7 * 24 * 3600_000;
const OPTIONS_MS = 2 * 60_000;
const MAX_PENDING = 50;
const MAX_PENDING_PER_NODE = 5;
const MAX_SESSIONS = 50;
const PREFIX = "session:";

interface Stored {
	id: string;
	hash: string;
	login: string;
	device: string;
	node: string;
	nodeId?: string;
	createdAt: number;
	expiresAt: number;
	lastUsedAt: number;
}

export class UserSessions {
	private readonly store: SessionStore;
	private readonly passkeys: Passkeys;
	private readonly now: () => number;
	private pending = new Map<
		string,
		{
			login: string;
			device: string;
			context: string;
			nodeId: string;
			expiresAt: number;
		}
	>();

	private byId = new Map<string, Stored>();
	private byHash = new Map<string, Stored>();

	constructor(deps: {
		store: SessionStore;
		passkeys: Passkeys;
		now?: () => number;
	}) {
		this.store = deps.store;
		this.passkeys = deps.passkeys;
		this.now = deps.now ?? Date.now;
		for (const { value } of this.store.metaByPrefix(PREFIX)) {
			try {
				const s = JSON.parse(value) as Stored;
				this.byId.set(s.id, s);
				this.byHash.set(s.hash, s);
			} catch {}
		}
	}

	async options(
		login: string,
		rp: RelyingParty,
		device: unknown,
		nodeId: string,
	) {
		const label = cleanLabel(device);
		const requestId = `session:${randomBytes(16).toString("base64url")}`;
		// The approvals code binds `context` into a session-purpose challenge,
		// so it can never stand in for an approval signature.
		const context = `${requestId}:${login}:${label}`;
		const options = await this.passkeys.sessionOptions(
			login,
			rp,
			context,
			`node:${nodeId}`,
		);
		const now = this.now();
		for (const [k, v] of this.pending)
			if (v.expiresAt <= now) this.pending.delete(k);
		const mine = [...this.pending].filter(([, v]) => v.nodeId === nodeId);
		for (const [k] of mine.slice(
			0,
			Math.max(0, mine.length - MAX_PENDING_PER_NODE + 1),
		))
			this.pending.delete(k);
		while (this.pending.size >= MAX_PENDING) {
			const oldest = this.pending.keys().next().value;
			if (oldest === undefined) break;
			this.pending.delete(oldest);
		}
		this.pending.set(requestId, {
			login,
			device: label,
			context,
			nodeId,
			expiresAt: now + OPTIONS_MS,
		});
		return { requestId, options };
	}

	async verify(
		login: string,
		rp: RelyingParty,
		input: { requestId: unknown; assertion: unknown },
		where: { node: string; nodeId: string; pulsarNode: boolean },
	): Promise<{ token: string; session: UserSessionInfo }> {
		const id = typeof input.requestId === "string" ? input.requestId : "";
		const p = this.pending.get(id);
		this.pending.delete(id);
		if (
			!p ||
			p.login !== login ||
			p.nodeId !== where.nodeId ||
			p.expiresAt <= this.now()
		)
			fail("bad_assertion", "unknown or used session request");
		await this.passkeys.verifySession(login, rp, p.context, input.assertion);
		// The browser's own device name, not the passkey's label: a synced
		// passkey keeps the name of the device it was registered on.
		return this.issue(login, p.device, where);
	}

	issue(
		login: string,
		device: string,
		where: { node: string; nodeId: string; pulsarNode: boolean },
	): { token: string; session: UserSessionInfo } {
		const token = randomBytes(32).toString("base64url");
		const now = this.now();
		const s: Stored = {
			id: randomBytes(8).toString("base64url"),
			hash: sha256hex(token),
			login,
			device: cleanLabel(device),
			node: where.node,
			nodeId: where.nodeId,
			createdAt: now,
			expiresAt:
				now + (where.pulsarNode ? PULSAR_NODE_SESSION_MS : DEVICE_SESSION_MS),
			lastUsedAt: now,
		};
		this.save(s);
		this.prune(login);
		return { token, session: info(s) };
	}

	check(
		token: string | null | undefined,
		login: string,
		nodeId: string,
	): UserSessionInfo | null {
		if (!token || token.length > 200) return null;
		const hash = sha256hex(token);
		const s = this.byHash.get(hash);
		if (
			!s ||
			s.login.toLowerCase() !== login.toLowerCase() ||
			!timingSafeEqual(Buffer.from(s.hash), Buffer.from(hash)) ||
			s.nodeId !== nodeId
		)
			return null;
		const now = this.now();
		if (s.expiresAt <= now) {
			this.delete(s);
			return null;
		}
		// Note use at most once a minute (a write per request is wasteful).
		if (now - s.lastUsedAt > 60_000) this.save({ ...s, lastUsedAt: now });
		return info(s);
	}

	list(login: string): UserSessionInfo[] {
		const now = this.now();
		const lower = login.toLowerCase();
		const out: Stored[] = [];
		for (const s of this.byId.values())
			if (s.login.toLowerCase() === lower && s.expiresAt > now) out.push(s);
		return out.sort((a, b) => b.createdAt - a.createdAt).map(info);
	}

	/** Ends one session (Settings, or the app signing out). */
	revoke(login: string, id: string): boolean {
		const s = this.byId.get(id);
		if (!s || s.login.toLowerCase() !== login.toLowerCase()) return false;
		this.delete(s);
		return true;
	}

	private save(s: Stored) {
		this.byId.set(s.id, s);
		this.byHash.set(s.hash, s);
		this.store.metaSet(PREFIX + s.id, JSON.stringify(s));
	}

	private delete(s: Stored) {
		this.byId.delete(s.id);
		this.byHash.delete(s.hash);
		this.store.metaDelete(PREFIX + s.id);
	}

	private prune(login: string) {
		const now = this.now();
		const mine = [...this.byId.values()]
			.filter((s) => s.login === login)
			.sort((a, b) => a.createdAt - b.createdAt);
		for (const s of mine) if (s.expiresAt <= now) this.delete(s);
		const live = mine.filter((s) => s.expiresAt > now);
		for (const s of live.slice(0, Math.max(0, live.length - MAX_SESSIONS)))
			this.delete(s);
	}
}

function info(s: Stored): UserSessionInfo {
	return {
		id: s.id,
		device: s.device,
		node: s.node,
		createdAt: s.createdAt,
		expiresAt: s.expiresAt,
		lastUsedAt: s.lastUsedAt,
	};
}
