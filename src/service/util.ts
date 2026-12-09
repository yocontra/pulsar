import { randomBytes } from "node:crypto";
import { HARNESSES } from "../harnesses/catalog.ts";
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
import { LIMITS } from "./limits.ts";
import { splitAddress } from "./pool.ts";
import { conversationScope } from "./session-history.ts";

/** A numeric request field clamped to [min, max]; missing or non-numeric input gets the default. */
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
		...(meta.acpTitle ? { conversationTitle: meta.acpTitle } : {}),
		...(isFolderGuess(agent) ? { sessionFrom: "folder" } : {}),
	};
}

/** A stopped session still has its harness in the address Pulsar assigned it. */
export function storedSenderHarness(id: string) {
	const local = splitAddress(id)?.localId ?? id;
	const at = local.indexOf(":");
	if (at < 1) return "unknown";
	const prefix = local.slice(0, at);
	return HARNESSES.find((h) => h.id === prefix)?.id ?? "unknown";
}

/** A stored message with its sender's public details, as receivers see it. */
export function delivered(
	msg: Message,
	sender: Agent | undefined,
): DeliveredMessage {
	return {
		...msg,
		// Agents read this shape (inbox, wait, ask, notifications): no tag look-alikes.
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

/** Records (or moves) one recipient's receipt for a message. */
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

/** Queues or holds a reply for an offline agent, enforcing inbound policy and inbox cap. */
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
