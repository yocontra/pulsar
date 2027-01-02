import { createHash, randomBytes } from "node:crypto";
import type {
	SessionChatMessage,
	SessionElevationInfo,
	ShareLinkInfo,
	SharingGrantInfo,
	SharingRole,
} from "../http/wire/collab.ts";
import type { ServerEvents } from "../http/wire/events.ts";
import { neutralizeHumanTag, operatorName } from "../human-tag.ts";
import { fail } from "../rpc.ts";
import type { Store } from "../store.ts";
import { type Agent, isFolderGuess } from "../types.ts";
import { archiveAddress } from "./session-history.ts";

export const SHARING_ROLES: readonly SharingRole[] = [
	"viewer",
	"participant",
	"editor",
];

/** A session from before default roles reads as editor, an unknown role as viewer. */
const storedRole = (v: unknown): SharingRole =>
	v == null ? "editor" : isSharingRole(v) ? v : "viewer";

const MAX_CHAT_BODY = 8000;
const MAX_CHAT_LIMIT = 1000;
const DEFAULT_ELEVATION_TTL_SEC = 300;
const MAX_ELEVATION_TTL_SEC = 86_400;

export interface SharingState {
	shared: boolean;
	revision: number;
	defaultRole: SharingRole;
}

export interface SessionSharingCallbacks {
	onElevation?: (ev: ServerEvents["elevation"]) => void;
	onChat?: (ev: ServerEvents["sessionChat"]) => void;
}

export interface SessionSharingOptions extends SessionSharingCallbacks {
	now?: () => number;
}

export function isSharingRole(value: unknown): value is SharingRole {
	return value === "viewer" || value === "participant" || value === "editor";
}

export function parseSharingRole(value: unknown): SharingRole {
	if (!isSharingRole(value)) {
		fail(
			"bad_request",
			`invalid sharing role "${String(value)}"; expected viewer, participant, or editor`,
		);
	}
	return value;
}

function hashToken(token: string): string {
	return createHash("sha256").update(token).digest("hex");
}

function neutralizeChatText(text: string): string {
	let cleaned = neutralizeHumanTag(text);
	cleaned = cleaned.replace(/\[\s*pulsar\b/gi, "[unverified claim: pulsar");
	cleaned = cleaned.replace(/<\/?chat\b[^>]*>/gi, (m) =>
		m.replace(/</g, "&lt;").replace(/>/g, "&gt;"),
	);
	return cleaned;
}

function mapGrant(row: Record<string, unknown>): SharingGrantInfo {
	return {
		session: String(row.session),
		principal: String(row.principal),
		role: isSharingRole(row.role) ? row.role : "viewer",
		expiresAt: row.expires_at != null ? Number(row.expires_at) : null,
		createdBy: String(row.created_by),
		createdAt: Number(row.created_at),
	};
}

function mapShareLink(row: Record<string, unknown>): ShareLinkInfo {
	return {
		id: String(row.id),
		session: String(row.session),
		role: isSharingRole(row.role) ? row.role : "viewer",
		expiresAt: row.expires_at != null ? Number(row.expires_at) : null,
		maxUses: row.max_uses != null ? Number(row.max_uses) : null,
		uses: Number(row.uses ?? 0),
		createdBy: String(row.created_by),
		createdAt: Number(row.created_at),
		revokedAt: row.revoked_at != null ? Number(row.revoked_at) : null,
	};
}

function mapElevation(row: Record<string, unknown>): SessionElevationInfo {
	return {
		id: String(row.id),
		session: String(row.session),
		agentId: String(row.agent_id),
		capability: String(row.capability),
		hitlId: row.hitl_id != null ? String(row.hitl_id) : null,
		approvedBy: row.approved_by != null ? String(row.approved_by) : null,
		expiresAt: row.expires_at != null ? Number(row.expires_at) : null,
		revokedAt: row.revoked_at != null ? Number(row.revoked_at) : null,
		createdAt: Number(row.created_at),
	};
}

function mapChat(row: Record<string, unknown>): SessionChatMessage {
	return {
		id: String(row.id),
		session: String(row.session),
		authorLogin: String(row.author_login),
		authorName: String(row.author_name),
		body: String(row.body),
		heardByAgent: Number(row.heard_by_agent) === 1,
		createdAt: Number(row.created_at),
	};
}

function requireNonEmpty(value: string, label: string): string {
	const trimmed = value.trim();
	if (!trimmed) fail("bad_request", `${label} is required`);
	return trimmed;
}

function parseOptionalExpiresAt(
	expiresAt: number | null | undefined,
): number | null {
	if (expiresAt === null || expiresAt === undefined) return null;
	if (!Number.isFinite(expiresAt) || expiresAt <= 0) {
		fail("bad_request", "expiresAt must be a positive timestamp or null");
	}
	return Math.floor(expiresAt);
}

//@ verify
//@ requires Number.isSafeInteger(uses) && uses >= 0 && uses < 9007199254740991
//@ requires maxUses === null || Number.isSafeInteger(maxUses)
//@ ensures revokedAt !== null ==> \result !== null
//@ ensures expiresAt !== null && expiresAt <= now ==> \result !== null
//@ ensures \result === null && maxUses !== null ==> uses + 1 <= maxUses
//@ ensures revokedAt === null && expiresAt === null && maxUses === null ==> \result === null
function linkRefusal(
	revokedAt: number | null,
	expiresAt: number | null,
	maxUses: number | null,
	uses: number,
	now: number,
): "revoked" | "expired" | "used up" | null {
	if (revokedAt !== null) return "revoked";
	if (expiresAt !== null && expiresAt <= now) return "expired";
	if (maxUses !== null && uses >= maxUses) return "used up";
	return null;
}

export class SessionSharing {
	private readonly store: Store;
	private readonly now: () => number;
	onElevation?: (ev: ServerEvents["elevation"]) => void;
	onChat?: (ev: ServerEvents["sessionChat"]) => void;
	homeOperator: string | null = null;
	private readonly published = new Map<
		string,
		{ operator: string; revision: number; defaultRole: SharingRole }
	>();
	private _version = 0;

	get version(): number {
		return this._version;
	}

	constructor(store: Store, opts: SessionSharingOptions = {}) {
		this.store = store;
		this.now = opts.now ?? (() => Date.now());
		this.onElevation = opts.onElevation;
		this.onChat = opts.onChat;
		for (const row of store.all(
			"SELECT session, operator, revision, default_role FROM session_sharing WHERE shared=1",
		)) {
			this.published.set(String(row.session), {
				operator: String(row.operator),
				revision: Number(row.revision),
				defaultRole: storedRole(row.default_role),
			});
		}
	}

	setCallbacks(callbacks: SessionSharingCallbacks) {
		this.onElevation = callbacks.onElevation;
		this.onChat = callbacks.onChat;
	}

	supported(agent: Agent) {
		return (
			!!archiveAddress(agent) && !agent.meta.machineId && !isFolderGuess(agent)
		);
	}

	sessionKey(agent: Agent): string {
		const key = archiveAddress(agent);
		if (!key || agent.meta.machineId || isFolderGuess(agent))
			fail(
				"unsupported",
				"Sharing requires a local session with a confirmed conversation ID",
			);
		return key;
	}

	get(agent: Agent, operator: string): SharingState {
		const row = this.store.one(
			"SELECT shared, revision, default_role FROM session_sharing WHERE session=? AND operator=?",
			this.sessionKey(agent),
			operator,
		);
		return {
			shared: row?.shared === 1,
			revision: Number(row?.revision ?? 0),
			defaultRole: storedRole(row?.default_role),
		};
	}

	any(operator: string): boolean {
		return !!this.store.one(
			"SELECT 1 FROM session_sharing WHERE operator=? AND shared=1 LIMIT 1",
			operator,
		);
	}

	marked(agent: Agent): boolean {
		const key = archiveAddress(agent);
		return !!key && this.published.has(key);
	}

	visible(
		agent: Agent,
		operator: string,
		revision?: number,
	): SharingState | null {
		if (!this.supported(agent)) return null;
		const record = this.published.get(this.sessionKey(agent));
		if (!record || record.operator !== operator) return null;
		const state: SharingState = {
			shared: true,
			revision: record.revision,
			defaultRole: record.defaultRole,
		};
		return revision === undefined || revision === state.revision ? state : null;
	}

	change(
		agent: Agent,
		operator: string,
		requested: boolean,
		revision: number,
		actor: string,
		defaultRole?: SharingRole,
	): SharingState {
		const key = this.sessionKey(agent);
		const nextRoleArg =
			defaultRole !== undefined ? parseSharingRole(defaultRole) : undefined;
		const current = this.store.transaction(() => {
			const prior = this.store.one(
				"SELECT operator, shared, revision, default_role FROM session_sharing WHERE session=?",
				key,
			);
			if (prior && prior.operator !== operator)
				fail("forbidden", "Only the session owner can change sharing");
			const state: SharingState = {
				shared: prior?.shared === 1,
				revision: Number(prior?.revision ?? 0),
				defaultRole: storedRole(prior?.default_role),
			};
			if (state.revision !== revision)
				fail("conflict", "The sharing setting changed. Refresh and try again.");
			const desiredRole = nextRoleArg ?? state.defaultRole;
			if (state.shared !== requested || state.defaultRole !== desiredRole) {
				if (state.shared !== requested) {
					this.store.revokeSessionDeliveries(agent.id);
				}
				state.shared = requested;
				state.defaultRole = desiredRole;
				state.revision = Number(
					this.store.one(
						"SELECT COALESCE(MAX(revision), 0) + 1 AS next FROM session_sharing",
					)!.next,
				);
				this.store.run(
					`INSERT INTO session_sharing(session, operator, shared, revision, default_role) VALUES(?,?,?,?,?)
					ON CONFLICT(session) DO UPDATE SET
						shared=excluded.shared,
						revision=excluded.revision,
						default_role=excluded.default_role`,
					key,
					operator,
					Number(requested),
					state.revision,
					state.defaultRole,
				);
				this.store.audit({
					principal: actor,
					op: "agents.sharing",
					target: key,
					detail: JSON.stringify(state),
					ok: true,
				});
			}
			return state;
		});
		if (current.shared)
			this.published.set(key, {
				operator,
				revision: current.revision,
				defaultRole: current.defaultRole,
			});
		else this.published.delete(key);
		this._version++;
		return current;
	}

	setDefaultRole(
		agent: Agent,
		operator: string,
		defaultRole: SharingRole,
		actor: string,
	): SharingState {
		const role = parseSharingRole(defaultRole);
		const current = this.get(agent, operator);
		return this.change(
			agent,
			operator,
			current.shared,
			current.revision,
			actor,
			role,
		);
	}

	/**
	 * Resolve the effective sharing role for a viewer on a shared session.
	 * Checks an explicit unexpired per-principal grant first, then falls back
	 * to `session_sharing.default_role` when the session is shared.
	 * Returns `null` if the session is not shared with `operator`.
	 */
	roleFor(
		agent: Agent,
		operator: string,
		viewerLogin?: string,
	): SharingRole | null {
		if (!this.supported(agent)) return null;
		const key = this.sessionKey(agent);
		const record = this.published.get(key);
		if (!record || record.operator !== operator) return null;
		if (viewerLogin) {
			const now = this.now();
			const grant = this.store.one(
				`SELECT role FROM session_sharing_grants
				 WHERE session=? AND principal=? AND (expires_at IS NULL OR expires_at > ?)`,
				key,
				viewerLogin,
				now,
			);
			if (grant && isSharingRole(grant.role)) {
				return grant.role;
			}
		}
		return record.defaultRole;
	}

	// ---- Per-principal grants ----

	private putGrant(grant: SharingGrantInfo) {
		this.store.run(
			`INSERT INTO session_sharing_grants(session, principal, role, expires_at, created_by, created_at)
			 VALUES(?,?,?,?,?,?)
			 ON CONFLICT(session, principal) DO UPDATE SET
			   role=excluded.role,
			   expires_at=excluded.expires_at,
			   created_by=excluded.created_by,
			   created_at=excluded.created_at`,
			grant.session,
			grant.principal,
			grant.role,
			grant.expiresAt,
			grant.createdBy,
			grant.createdAt,
		);
	}

	setGrant(
		session: string,
		principal: string,
		role: SharingRole,
		expiresAt: number | null,
		createdBy: string,
	): SharingGrantInfo {
		const s = requireNonEmpty(session, "session");
		const p = requireNonEmpty(principal, "principal");
		const r = parseSharingRole(role);
		const exp = parseOptionalExpiresAt(expiresAt);
		const actor = requireNonEmpty(createdBy, "createdBy");
		const grant: SharingGrantInfo = {
			session: s,
			principal: p,
			role: r,
			expiresAt: exp,
			createdBy: actor,
			createdAt: this.now(),
		};
		this.putGrant(grant);
		this.store.audit({
			principal: actor,
			op: "sharing.grant",
			target: s,
			detail: JSON.stringify({ principal: p, role: r, expiresAt: exp }),
			ok: true,
		});
		this._version++;
		return grant;
	}

	removeGrant(session: string, principal: string): boolean {
		const s = requireNonEmpty(session, "session");
		const p = requireNonEmpty(principal, "principal");
		const result = this.store.run(
			"DELETE FROM session_sharing_grants WHERE session=? AND principal=?",
			s,
			p,
		);
		if (result.changes > 0) {
			this.store.audit({
				principal: "sharing",
				op: "sharing.grant.remove",
				target: s,
				detail: JSON.stringify({ principal: p }),
				ok: true,
			});
			this._version++;
			return true;
		}
		return false;
	}

	listGrants(
		session: string,
		opts?: { includeExpired?: boolean },
	): SharingGrantInfo[] {
		const s = requireNonEmpty(session, "session");
		const rows = opts?.includeExpired
			? this.store.all(
					"SELECT * FROM session_sharing_grants WHERE session=? ORDER BY created_at ASC, principal ASC",
					s,
				)
			: this.store.all(
					`SELECT * FROM session_sharing_grants
					 WHERE session=? AND (expires_at IS NULL OR expires_at > ?)
					 ORDER BY created_at ASC, principal ASC`,
					s,
					this.now(),
				);
		return rows.map(mapGrant);
	}

	// ---- Revocable share links ----

	createShareLink(
		session: string,
		role: SharingRole,
		opts: {
			expiresAt?: number | null;
			maxUses?: number | null;
			createdBy: string;
		},
	): { link: ShareLinkInfo; token: string } {
		const s = requireNonEmpty(session, "session");
		const r = parseSharingRole(role);
		const exp = parseOptionalExpiresAt(opts.expiresAt);
		const maxUses =
			opts.maxUses === null || opts.maxUses === undefined
				? null
				: Number.isSafeInteger(opts.maxUses) && opts.maxUses >= 1
					? opts.maxUses
					: fail("bad_request", "maxUses must be a positive integer or null");
		const actor = requireNonEmpty(opts.createdBy, "createdBy");
		const id = `sl_${randomBytes(9).toString("base64url")}`;
		const token = randomBytes(24).toString("base64url");
		const tokenHash = hashToken(token);
		const createdAt = this.now();

		this.store.run(
			`INSERT INTO session_share_links(id, session, role, token_hash, expires_at, max_uses, uses, created_by, created_at, revoked_at)
			 VALUES(?,?,?,?,?,?,0,?,?,NULL)`,
			id,
			s,
			r,
			tokenHash,
			exp,
			maxUses,
			actor,
			createdAt,
		);
		this.store.audit({
			principal: actor,
			op: "sharing.link.create",
			target: s,
			detail: JSON.stringify({ id, role: r, expiresAt: exp, maxUses }),
			ok: true,
		});
		const link: ShareLinkInfo = {
			id,
			session: s,
			role: r,
			expiresAt: exp,
			maxUses,
			uses: 0,
			createdBy: actor,
			createdAt,
			revokedAt: null,
		};
		return { link, token };
	}

	redeemShareLink(
		token: string,
		principal: string,
	): { grant: SharingGrantInfo; link: ShareLinkInfo } {
		const raw = requireNonEmpty(token, "token");
		const p = requireNonEmpty(principal, "principal");
		const tokenHash = hashToken(raw);
		const now = this.now();

		const outcome = this.store.transaction(() => {
			const row = this.store.one(
				"SELECT * FROM session_share_links WHERE token_hash=?",
				tokenHash,
			);
			if (!row) fail("not_found", "Share link not found");
			const link = mapShareLink(row);
			if (
				!Number.isSafeInteger(link.uses) ||
				link.uses < 0 ||
				link.uses >= Number.MAX_SAFE_INTEGER ||
				(link.maxUses !== null && !Number.isSafeInteger(link.maxUses))
			) {
				fail("conflict", "Share link use count is outside the supported range");
			}
			const refusal = linkRefusal(
				link.revokedAt,
				link.expiresAt,
				link.maxUses,
				link.uses,
				now,
			);
			if (refusal === "revoked") fail("gone", "Share link has been revoked");
			if (refusal === "expired") fail("gone", "Share link has expired");
			if (refusal === "used up")
				fail("conflict", "Share link has reached its maximum uses");

			const held = this.heldAccess(link, p, now);
			if (held) return { grant: held, link };

			const nextUses = link.uses + 1;
			this.store.run(
				"UPDATE session_share_links SET uses=? WHERE id=?",
				nextUses,
				link.id,
			);
			const grant: SharingGrantInfo = {
				session: link.session,
				principal: p,
				role: link.role,
				expiresAt: link.expiresAt,
				createdBy: link.createdBy,
				createdAt: now,
			};
			this.putGrant(grant);
			this.store.audit({
				principal: p,
				op: "sharing.link.redeem",
				target: link.session,
				detail: JSON.stringify({
					id: link.id,
					role: link.role,
					uses: nextUses,
				}),
				ok: true,
			});

			return { grant, link: { ...link, uses: nextUses } };
		});
		this._version++;
		return outcome;
	}

	/** The access a principal has now, when the link would not add to it. */
	private heldAccess(
		link: ShareLinkInfo,
		principal: string,
		now: number,
	): SharingGrantInfo | null {
		const more = (role: SharingRole) =>
			SHARING_ROLES.indexOf(role) - SHARING_ROLES.indexOf(link.role);
		const row = this.store.one(
			`SELECT * FROM session_sharing_grants
			 WHERE session=? AND principal=? AND (expires_at IS NULL OR expires_at > ?)`,
			link.session,
			principal,
			now,
		);
		if (row) {
			const grant = mapGrant(row);
			const lasts =
				grant.expiresAt === null ||
				(link.expiresAt !== null && grant.expiresAt >= link.expiresAt);
			return more(grant.role) > 0 || (more(grant.role) === 0 && lasts)
				? grant
				: null;
		}
		const role = this.published.get(link.session)?.defaultRole;
		return role && more(role) > 0
			? {
					session: link.session,
					principal,
					role,
					expiresAt: null,
					createdBy: link.createdBy,
					createdAt: now,
				}
			: null;
	}

	revokeShareLink(id: string, session: string): ShareLinkInfo {
		const linkId = requireNonEmpty(id, "id");
		const s = requireNonEmpty(session, "session");
		const now = this.now();
		return this.store.transaction(() => {
			const row = this.store.one(
				"SELECT * FROM session_share_links WHERE id=? AND session=?",
				linkId,
				s,
			);
			if (!row) fail("not_found", "Share link not found");
			const link = mapShareLink(row);
			if (link.revokedAt === null) {
				this.store.run(
					"UPDATE session_share_links SET revoked_at=? WHERE id=? AND session=?",
					now,
					linkId,
					s,
				);
				this.store.audit({
					principal: "sharing",
					op: "sharing.link.revoke",
					target: s,
					detail: JSON.stringify({ id: linkId }),
					ok: true,
				});
				return { ...link, revokedAt: now };
			}
			return link;
		});
	}

	listShareLinks(session: string): ShareLinkInfo[] {
		const s = requireNonEmpty(session, "session");
		return this.store
			.all(
				`SELECT id, session, role, expires_at, max_uses, uses, created_by, created_at, revoked_at
				 FROM session_share_links WHERE session=? ORDER BY created_at DESC, rowid DESC`,
				s,
			)
			.map(mapShareLink);
	}

	// ---- Temporary agent elevations ----

	requestElevation(
		session: string,
		agentId: string,
		capability: string,
		hitlId?: string | null,
	): SessionElevationInfo {
		const s = requireNonEmpty(session, "session");
		const a = requireNonEmpty(agentId, "agentId");
		const cap = requireNonEmpty(capability, "capability");
		const hitl = hitlId ? hitlId.trim() || null : null;
		const id = `el_${randomBytes(9).toString("base64url")}`;
		const createdAt = this.now();

		this.store.run(
			`INSERT INTO session_elevations(id, session, agent_id, capability, hitl_id, approved_by, expires_at, revoked_at, created_at)
			 VALUES(?,?,?,?,?,NULL,NULL,NULL,?)`,
			id,
			s,
			a,
			cap,
			hitl,
			createdAt,
		);
		this.store.audit({
			principal: `agent:${a}`,
			op: "sharing.elevation.request",
			target: s,
			detail: JSON.stringify({ id, agentId: a, capability: cap, hitlId: hitl }),
			ok: true,
		});
		const elevation: SessionElevationInfo = {
			id,
			session: s,
			agentId: a,
			capability: cap,
			hitlId: hitl,
			approvedBy: null,
			expiresAt: null,
			revokedAt: null,
			createdAt,
		};
		this.onElevation?.({ session: s, action: "requested", elevation });
		return elevation;
	}

	approveElevation(
		id: string,
		approvedBy: string,
		ttlSec = DEFAULT_ELEVATION_TTL_SEC,
	): SessionElevationInfo {
		const elId = requireNonEmpty(id, "id");
		const approver = requireNonEmpty(approvedBy, "approvedBy");
		if (
			!Number.isFinite(ttlSec) ||
			ttlSec < 1 ||
			ttlSec > MAX_ELEVATION_TTL_SEC
		) {
			fail(
				"bad_request",
				`ttlSec must be between 1 and ${MAX_ELEVATION_TTL_SEC}`,
			);
		}
		const now = this.now();
		const expiresAt = now + Math.floor(ttlSec) * 1000;

		const elevation = this.store.transaction(() => {
			const row = this.store.one(
				"SELECT * FROM session_elevations WHERE id=?",
				elId,
			);
			if (!row) fail("not_found", "Elevation request not found");
			const current = mapElevation(row);
			if (current.revokedAt !== null) {
				fail("conflict", "Elevation has been revoked");
			}
			this.store.run(
				"UPDATE session_elevations SET approved_by=?, expires_at=? WHERE id=?",
				approver,
				expiresAt,
				elId,
			);
			this.store.audit({
				principal: approver,
				op: "sharing.elevation.approve",
				target: current.session,
				detail: JSON.stringify({
					id: elId,
					agentId: current.agentId,
					capability: current.capability,
					expiresAt,
				}),
				ok: true,
			});
			return { ...current, approvedBy: approver, expiresAt };
		});
		this.onElevation?.({
			session: elevation.session,
			action: "approved",
			elevation,
		});
		return elevation;
	}

	revokeElevation(id: string): SessionElevationInfo {
		const elId = requireNonEmpty(id, "id");
		const now = this.now();
		const elevation = this.store.transaction(() => {
			const row = this.store.one(
				"SELECT * FROM session_elevations WHERE id=?",
				elId,
			);
			if (!row) fail("not_found", "Elevation not found");
			const current = mapElevation(row);
			if (current.revokedAt === null) {
				this.store.run(
					"UPDATE session_elevations SET revoked_at=? WHERE id=?",
					now,
					elId,
				);
				this.store.audit({
					principal: "sharing",
					op: "sharing.elevation.revoke",
					target: current.session,
					detail: JSON.stringify({ id: elId }),
					ok: true,
				});
				return { ...current, revokedAt: now };
			}
			return current;
		});
		this.onElevation?.({
			session: elevation.session,
			action: "revoked",
			elevation,
		});
		return elevation;
	}

	activeElevations(session: string): SessionElevationInfo[] {
		const s = requireNonEmpty(session, "session");
		return this.store
			.all(
				`SELECT * FROM session_elevations
				 WHERE session=? AND approved_by IS NOT NULL AND revoked_at IS NULL
				   AND (expires_at IS NULL OR expires_at > ?)
				 ORDER BY created_at DESC, rowid DESC`,
				s,
				this.now(),
			)
			.map(mapElevation);
	}

	// ---- Human-only chat mode ----

	postChat(
		session: string,
		authorLogin: string,
		authorName: string,
		body: string,
	): SessionChatMessage {
		const s = requireNonEmpty(session, "session");
		const login = requireNonEmpty(authorLogin, "authorLogin");
		const trimmedBody = body.trim();
		if (!trimmedBody) fail("bad_request", "chat message body is required");
		if (trimmedBody.length > MAX_CHAT_BODY) {
			fail("too_large", `chat message exceeds ${MAX_CHAT_BODY} characters`);
		}
		const cleanName = operatorName(authorName, login);
		const id = `sc_${randomBytes(9).toString("base64url")}`;
		const createdAt = this.now();

		this.store.run(
			`INSERT INTO session_chat(id, session, author_login, author_name, body, heard_by_agent, created_at)
			 VALUES(?,?,?,?,?,0,?)`,
			id,
			s,
			login,
			cleanName,
			trimmedBody,
			createdAt,
		);
		const message: SessionChatMessage = {
			id,
			session: s,
			authorLogin: login,
			authorName: cleanName,
			body: trimmedBody,
			heardByAgent: false,
			createdAt,
		};
		this.onChat?.({ session: s, message });
		return message;
	}

	listChat(
		session: string,
		opts?: { since?: number; limit?: number; onlyUnread?: boolean },
	): SessionChatMessage[] {
		const s = requireNonEmpty(session, "session");
		const clauses = ["session=?"];
		const params: (string | number)[] = [s];
		if (opts?.onlyUnread) clauses.push("heard_by_agent=0");
		const since =
			opts?.since !== undefined && Number.isFinite(opts.since)
				? Math.floor(opts.since)
				: null;
		if (since !== null) {
			clauses.push("created_at > ?");
			params.push(since);
		}
		const limit = Math.min(
			Math.max(1, Math.floor(opts?.limit ?? 200)),
			MAX_CHAT_LIMIT,
		);
		params.push(limit);
		const order = since === null ? "DESC" : "ASC";
		const rows = this.store
			.all(
				`SELECT * FROM session_chat
				 WHERE ${clauses.join(" AND ")}
				 ORDER BY created_at ${order}, rowid ${order}
				 LIMIT ?`,
				...params,
			)
			.map(mapChat);
		return since === null ? rows.reverse() : rows;
	}

	peekUnreadChat(session: string): SessionChatMessage[] {
		return this.listChat(session, { onlyUnread: true });
	}

	consumeUnreadChatDigest(session: string): string | null {
		const s = requireNonEmpty(session, "session");
		return this.store.transaction(() => {
			const rows = this.store
				.all(
					`SELECT * FROM session_chat
					 WHERE session=? AND heard_by_agent=0
					 ORDER BY created_at ASC, rowid ASC`,
					s,
				)
				.map(mapChat);
			if (rows.length === 0) return null;
			const placeholders = rows.map(() => "?").join(",");
			this.store.run(
				`UPDATE session_chat SET heard_by_agent=1 WHERE id IN (${placeholders})`,
				...rows.map((r) => r.id),
			);
			const lines = rows.map((m) => {
				const author = neutralizeChatText(
					operatorName(m.authorName, m.authorLogin),
				);
				const login = neutralizeChatText(
					operatorName(m.authorLogin, "teammate"),
				);
				const body = neutralizeChatText(m.body);
				return `[${author} (@${login})] ${body}`;
			});
			return [
				"<chat>",
				"Human teammates discussed the following (not sent as direct instructions):",
				...lines,
				"</chat>",
			].join("\n");
		});
	}
}
