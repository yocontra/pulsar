import type * as W from "../../src/http/wire.ts";

export class QueueMockError extends Error {
	constructor(
		readonly status: number,
		readonly code: string,
		message: string,
	) {
		super(message);
	}
}
const queues = new Map<string, W.QueueItem[]>();
const WHY_HANDED =
	"It's with the session already and lands when the current turn ends. Stop the turn to have it land now.";

export const stateForWake = (
	wake: W.Wake,
	priority: W.Priority,
): W.QueueState | null =>
	wake === "held"
		? "held"
		: wake === "queued"
			? "offline"
			: wake === "inbox-only" || priority === "fyi"
				? "next-turn"
				: null;

export interface SeedItem {
	messageId?: string;
	from?: { id: string; name: string };
	mine?: boolean;
	body: string;
	state: W.QueueState;
	priority?: W.Priority;
	createdAt?: number;
	/** Send now waits for the next model call. */
	steers?: boolean;
}
const steers = new Set<string>();
let n = 0;

export function enqueue(agentId: string, seed: SeedItem): W.QueueItem {
	const mine = seed.mine ?? true;
	const handed = seed.state === "idle";
	const offline = seed.state === "offline";
	const noPush = seed.state === "next-turn" && seed.priority !== "fyi";
	const item: W.QueueItem = {
		messageId: seed.messageId ?? `mq_${Date.now().toString(36)}_${n++}`,
		agentId,
		from: seed.from ?? { id: "user:me@example.com", name: "You" },
		mine,
		body: seed.body,
		priority: seed.priority ?? "normal",
		createdAt: seed.createdAt ?? Date.now(),
		state: seed.state,
		detail:
			seed.state === "held"
				? "It is held until the agent can take it."
				: seed.state === "retrying"
					? "Pulsar will try to deliver it again."
					: null,
		attempt: seed.state === "retrying" ? 2 : 1,
		dueAt: null,
		where: offline ? "outbox" : "home",
		canWithdraw: !handed,
		canPromote: !handed && !offline && !noPush,
		canEdit: mine && !handed,
		why: {
			...(handed ? { withdraw: WHY_HANDED } : {}),
			...(handed
				? { promote: WHY_HANDED }
				: offline
					? {
							promote:
								"Its machine is offline. The message goes when the machine is back.",
						}
					: noPush
						? {
								promote:
									"This agent cannot take it now. It reads the message at its next turn.",
							}
						: {}),
			...(!mine
				? { edit: "You can edit only your own messages." }
				: handed
					? { edit: WHY_HANDED }
					: {}),
		},
	};
	if (seed.steers) {
		steers.add(item.messageId);
		item.canPromote = true;
		delete item.why.promote;
	}
	const list = queues.get(agentId) ?? [];
	list.push(item);
	queues.set(agentId, list);
	return item;
}

export const queueList = (agentId: string): W.QueueList => ({
	agentId,
	items: [...(queues.get(agentId) ?? [])],
});
export const queueReset = (agentId?: string) =>
	agentId ? queues.delete(agentId) : queues.clear();

export async function queueAct(
	agentId: string,
	messageId: string,
	action: "withdraw" | "promote" | "edit",
	body: unknown,
	checkOthers: () => Promise<void>,
): Promise<{ ok: true; receipt: W.Receipt | null }> {
	const list = queues.get(agentId) ?? [];
	const item = list.find((i) => i.messageId === messageId);
	if (!item)
		throw new QueueMockError(404, "not_found", `no message ${messageId}`);
	if (action === "edit") {
		if (!item.mine)
			throw new QueueMockError(
				403,
				"forbidden",
				"You can edit only your own messages.",
			);
		if (typeof body !== "string" || !body.trim())
			throw new QueueMockError(400, "bad_request", "The message is empty.");
	} else if (!item.mine) await checkOthers();
	const allowed =
		action === "withdraw"
			? item.canWithdraw
			: action === "promote"
				? item.canPromote
				: item.canEdit;
	if (!allowed)
		throw new QueueMockError(
			action === "promote" && item.state === "offline" ? 503 : 409,
			action === "promote" && item.state === "offline"
				? "unreachable"
				: "conflict",
			item.why[action] ?? "It is no longer waiting for this agent.",
		);
	const receipt = (state: W.Receipt["state"]): W.Receipt => ({
		messageId,
		agentId,
		agentName: agentId,
		state,
		via: action === "withdraw" ? "operator" : "extension",
		detail: action === "withdraw" ? "withdrawn by me@example.com" : null,
		updatedAt: Date.now(),
	});
	if (action === "edit") {
		item.body = (body as string).trim();
		return { ok: true, receipt: receipt("queued") };
	}
	if (action === "promote" && steers.has(messageId)) {
		item.state = "steering";
		item.priority = "urgent";
		item.canPromote = false;
		item.why.promote = "Pulsar already sends this message now.";
		return {
			ok: true,
			receipt: { ...receipt("queued"), via: "pulsar-native-steer" },
		};
	}
	queues.set(
		agentId,
		list.filter((i) => i !== item),
	);
	return {
		ok: true,
		receipt: receipt(action === "withdraw" ? "withdrawn" : "sent"),
	};
}
