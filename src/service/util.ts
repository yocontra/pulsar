import { randomBytes } from "node:crypto";
import { HARNESSES } from "../harness-catalog/catalog.ts";
import { neutralizeHumanTag } from "../human-tag.ts";
import { OFFLINE_HELD_DETAIL, OFFLINE_INBOX_DETAIL } from "../receipt-label.ts";
import type { QueuedDeliveryAction, Store } from "../store.ts";
import type {
	Agent,
	DeliveredMessage,
	Message,
	Priority,
	PublicAgent,
	Receipt,
} from "../types.ts";
import { isFolderGuess } from "../types.ts";
import type { EventBus } from "./events.ts";
import { LIMITS } from "./limits.ts";
import { isLocalSubagentId, isRemote, splitAddress } from "./pool.ts";
import type { Registry } from "./registry.ts";
import type { Router } from "./router.ts";
import { conversationScope } from "./session-history.ts";
import type { Waiters } from "./waiters.ts";

export interface BusDeps {
	store: Store;
	registry: Registry;
	router: Router;
	waiters: Waiters;
	events: EventBus;
	resolveSubagent?: (id: string) => Promise<Agent | undefined>;
}

export async function resolveSubagentFallback(
	store: Store,
	registry: Registry,
	resolveSubagent: (id: string) => Promise<Agent | undefined>,
	raw: string,
	excludeId?: string,
): Promise<Agent | undefined> {
	const parts = splitAddress(raw);
	const local = parts?.machineId === store.machineId() ? parts.localId : raw;
	if (!local || local === excludeId) return undefined;
	const child = isLocalSubagentId(local)
		? await resolveSubagent(local)
		: registry.legacySubagentTarget(local);
	return child && child.id !== excludeId ? child : undefined;
}

export async function resolveAgentOrSubagent(
	store: Store,
	registry: Registry,
	resolveSubagent: (id: string) => Promise<Agent | undefined>,
	target: string,
	sender: Agent,
	excludeSender = true,
): Promise<Agent[]> {
	const matched = registry.resolveAgentAddress(target, sender);
	if (matched.length > 0) return matched;
	const child = await resolveSubagentFallback(
		store,
		registry,
		resolveSubagent,
		target,
		excludeSender ? sender.id : undefined,
	);
	return child ? [child] : [];
}

export async function deliverToTargets(
	router: Router,
	message: Message,
	sender: Agent,
	targets: Agent[],
): Promise<Receipt[]> {
	const local = targets.filter((t) => !isRemote(t));
	const remote = targets.filter(isRemote);
	return [
		...(await Promise.all(
			local.map((t) => router.deliver(message, sender, t)),
		)),
		...router.deliverRemote(message, sender, remote),
	];
}

export { defined, safeJsonParse } from "../util.ts";

export const isRecord = (v: unknown): v is Record<string, unknown> =>
	!!v && typeof v === "object" && !Array.isArray(v);

export const optStr = (v: unknown): string | undefined =>
	typeof v === "string" ? v : undefined;

export const optNum = (v: unknown): number | undefined =>
	typeof v === "number" ? v : undefined;

export const optBool = (v: unknown): boolean | undefined =>
	typeof v === "boolean" ? v : undefined;

export const optStrs = (v: unknown): string[] | undefined =>
	Array.isArray(v) ? v.map(String) : undefined;

export const optNullableStr = (v: unknown): string | null | undefined =>
	typeof v === "string" || v === null ? v : undefined;

export const optStrOrNull = (v: unknown): string | null | undefined =>
	v === undefined ? undefined : v === null ? null : String(v);

export function clampInt(
	raw: unknown,
	fallback: number,
	min: number,
	max: number,
) {
	const n = Number(raw ?? fallback);
	const value = Number.isFinite(n) ? Math.trunc(n) : fallback;
	return Math.min(Math.max(value, min), max);
}

export function normalPriority(priority: Priority): Priority {
	return ["urgent", "normal", "fyi"].includes(priority) ? priority : "normal";
}

export function newId(prefix: string): string {
	return `${prefix}_${Date.now().toString(36)}${randomBytes(4).toString("hex")}`;
}

export function toPublic(agent: Agent): PublicAgent {
	const { meta, ...rest } = agent;
	return {
		...rest,
		...(meta.acpTitle
			? { conversationTitle: meta.acpTitle }
			: agent.harness === "codex" && meta.harnessName
				? { conversationTitle: meta.harnessName }
				: {}),
		...(isFolderGuess(agent) ? { sessionFrom: "folder" } : {}),
	};
}

export function storedSenderHarness(id: string) {
	const local = splitAddress(id)?.localId ?? id;
	const at = local.indexOf(":");
	if (at < 1) return "unknown";
	const prefix = local.slice(0, at);
	return HARNESSES.find((h) => h.id === prefix)?.id ?? "unknown";
}

export function delivered(
	msg: Message,
	sender: Agent | undefined,
): DeliveredMessage {
	return {
		...msg,
		body: neutralizeHumanTag(msg.body),
		from: {
			id: msg.fromId,
			name: neutralizeHumanTag(msg.fromName),
			harness: sender?.harness ?? storedSenderHarness(msg.fromId),
			project: sender?.project ?? null,
		},
	};
}

export { type Framing, formatPush, type PushMessage } from "../push-frame.ts";

export function writeReceipt(
	store: Store,
	messageId: string,
	agent: Agent,
	state: Receipt["state"],
	via: string | null,
	detail: string | null,
	queuedAction: QueuedDeliveryAction = "wait",
): Receipt {
	const r: Receipt = {
		messageId,
		agentId: agent.id,
		agentName: agent.name,
		state,
		via,
		detail,
		updatedAt: Date.now(),
	};
	if (
		!store.setReceipt(r, conversationScope(agent), queuedAction) ||
		state === "unknown"
	)
		return store.receipt(messageId, agent.id) ?? r;
	return r;
}

export function writeOfflineReceipt(
	store: Store,
	messageId: string,
	recipient: Agent,
): Receipt {
	if (recipient.inbound === "refuse")
		return writeReceipt(
			store,
			messageId,
			recipient,
			"refused",
			null,
			"recipient refuses messages",
		);
	if (recipient.inbound === "hold")
		return writeReceipt(
			store,
			messageId,
			recipient,
			"held",
			null,
			OFFLINE_HELD_DETAIL,
		);
	if (
		store.unreadCount(recipient.id, conversationScope(recipient)) >=
		LIMITS.inboxCap
	)
		return writeReceipt(
			store,
			messageId,
			recipient,
			"refused",
			null,
			`recipient inbox is full (${LIMITS.inboxCap} unread)`,
		);
	return writeReceipt(
		store,
		messageId,
		recipient,
		"queued",
		null,
		OFFLINE_INBOX_DETAIL,
	);
}

export const stripPrefix = (s: string, prefix: string) =>
	s.startsWith(prefix) ? s.slice(prefix.length) : s;

/** Keeps at most 32 string labels, cut to the stored key and value lengths. */
export function sanitizeLabels(
	raw?: Record<string, string>,
): Record<string, string> {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
	const out: Record<string, string> = {};
	for (const [k, v] of Object.entries(raw)) {
		const key = k.trim();
		if (!key || typeof v !== "string") continue;
		out[key.slice(0, 64)] = v.slice(0, 256);
		if (Object.keys(out).length >= 32) break;
	}
	return out;
}
