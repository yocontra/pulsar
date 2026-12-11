import type { SessionUpdate } from "@agentclientprotocol/sdk";
import { lazyCrypto } from "../lazy.ts";
import { ANTIGRAVITY_SESSION_ID } from "./antigravity-ident.ts";

export const ACP_TOOL_KEY = "PULSAR_ACP_TOOL_KEY";

export function acpToolProof(
	key: string,
	id: unknown,
	name: unknown,
	args: unknown,
) {
	if (
		typeof id !== "string" ||
		!/^[A-Za-z0-9_-]{1,160}$/.test(id) ||
		typeof name !== "string" ||
		!/^[a-z_]{1,50}$/.test(name) ||
		!args ||
		typeof args !== "object" ||
		Array.isArray(args)
	)
		return;
	const entries = Object.entries(args).sort(([a], [b]) =>
		a < b ? -1 : a > b ? 1 : 0,
	);
	const payload = JSON.stringify([id, name, entries]);
	return lazyCrypto().createHmac("sha256", key).update(payload).digest("hex");
}

export function antigravityToolClaim(
	key: string,
	root: string,
	meta: Record<string, unknown> | undefined,
	tool: string,
) {
	const id = meta?.["antigravity.google/conversation_id"];
	if (
		!ANTIGRAVITY_SESSION_ID.test(root) ||
		meta?.["antigravity.google/root_conversation_id"] !== root ||
		typeof id !== "string" ||
		!ANTIGRAVITY_SESSION_ID.test(id)
	)
		return;
	return hostToolClaim(key, root, id, tool);
}

export function hostToolClaim(
	key: string,
	root: string,
	id: string,
	tool: string,
) {
	const callId = `${id}_${Date.now().toString(36)}_${lazyCrypto().randomUUID()}`;
	const proof = acpToolProof(key, callId, tool, { root });
	return proof ? { callId, proof } : undefined;
}

export class AcpToolScopes {
	private readonly calls = new Map<
		string,
		{ session: string; proof: string; tool: string; expires: number }
	>();
	private readonly claims = new Map<string, number>();
	consumeHostClaim(
		root: string,
		callId: unknown,
		proof: unknown,
		tool: unknown,
		validSession: RegExp = ANTIGRAVITY_SESSION_ID,
	) {
		if (typeof callId !== "string" || typeof proof !== "string") return;
		const parts = callId.split("_");
		const nonce = parts.pop(),
			timestamp = parts.pop(),
			session = parts.join("_");
		if (
			!session ||
			!timestamp ||
			!nonce ||
			!validSession.test(session) ||
			!ANTIGRAVITY_SESSION_ID.test(nonce) ||
			!/^[a-z0-9]{7,10}$/.test(timestamp)
		)
			return;
		const issued = parseInt(timestamp, 36),
			now = Date.now(),
			expires = issued + 30_000;
		if (
			issued > now ||
			now >= expires ||
			this.claims.has(callId) ||
			acpToolProof(this.key, callId, tool, { root }) !== proof
		)
			return;
		for (const [id, until] of this.claims)
			if (until <= now) this.claims.delete(id);
		if (this.claims.size >= 4096) return;
		this.claims.set(callId, expires);
		return session;
	}
	private readonly seen = new Set<string>();
	private readonly key: string;
	constructor(key: string) {
		this.key = key;
	}
	observe(session: string, update: SessionUpdate) {
		if (
			update.sessionUpdate !== "tool_call" &&
			update.sessionUpdate !== "tool_call_update"
		)
			return;
		const id = update.toolCallId;
		if (update.status === "completed" || update.status === "failed") {
			this.calls.delete(id);
			return;
		}
		if (update.sessionUpdate !== "tool_call") return;
		const tool = update.name?.match(/^mcp__pulsar__([a-z_]+)$/)?.[1];
		if (!tool) return;
		const proof = acpToolProof(this.key, id, tool, update.rawInput);
		if (!proof) return;
		if (this.calls.has(id) || this.seen.has(id)) {
			this.calls.delete(id);
			return;
		}
		const now = Date.now();
		for (const [key, call] of this.calls)
			if (call.expires <= now) this.calls.delete(key);
		if (this.calls.size >= 256) return;
		this.seen.add(id);
		if (this.seen.size > 4096)
			this.seen.delete(this.seen.values().next().value!);
		this.calls.set(id, { session, proof, tool, expires: now + 15 * 60_000 });
	}
	consume(id: unknown, proof: unknown, tool: unknown) {
		if (typeof id !== "string") return;
		const call = this.calls.get(id);
		if (
			!call ||
			call.expires <= Date.now() ||
			call.proof !== proof ||
			call.tool !== tool
		)
			return;
		this.calls.delete(id);
		return call.session;
	}
}
