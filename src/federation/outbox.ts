import { createHmac, randomBytes } from "node:crypto";
import { receiptLabel } from "../receipt-label.ts";
import { RpcError } from "../rpc.ts";
import type { PulsarService } from "../service/index.ts";
import { isLocalSubagentId } from "../service/pool.ts";
import { writeReceipt } from "../service/util.ts";
import type { Agent, Message, Receipt, ReceiptState } from "../types.ts";
import { RECEIPT_STATES as ALL_RECEIPT_STATES } from "../types.ts";
import {
	clean,
	type FedReceipt,
	type FedSender,
	type FrameResult,
	fedReceipt,
	jitter,
	RECEIPTS2,
	REPLY_REFS,
	UNKNOWN_RECEIPTS,
	type UpFrame,
} from "./protocol.ts";
import { type ReceiptUpdate, sendReceiptBatches } from "./receipt-batches.ts";
import type { Peer, PoolState } from "./state.ts";
import type { TailnetNode } from "./tailnet.ts";

const PERMANENT = new Set([
	"rate_limited",
	"forbidden",
	"bad_request",
	"unsupported",
]);

const RECEIPT_STATES = new Set<ReceiptState>(ALL_RECEIPT_STATES);

export interface FedOutboxCtx {
	service: PulsarService;
	state: PoolState;
	readonly stopped: boolean;
	stateRef: { sendingReceipts: boolean; aliasSecret?: string };
	log(line: string): void;
	post(
		peer: Peer,
		frames: UpFrame[],
		timeoutMs?: number,
	): Promise<FrameResult[]>;
	heard(peer: Peer): void;
	failed(peer: Peer): void;
	sender(id: string, fromName: string): Agent | null;
	waiting(peer: Peer | undefined, machineId: string): string;
	personalPeer(node: TailnetNode): boolean;
	teamPeer(node: TailnetNode): boolean;
	teamOperator(peer: Peer): string | null;
	peerHas(machineId: string, feature: string): boolean;
	readyReceipt(peer: string, receipt: Receipt): boolean;
}

export function outboxTick(ctx: FedOutboxCtx) {
	if (ctx.stopped) return;
	const { store } = ctx.service;
	const now = Date.now();
	for (const e of store.outboxExpire(now)) {
		const peer = ctx.state.peers.get(e.peer);
		for (const id of e.targetIds) {
			const address = `${e.peer}/${id}`;
			const target =
				ctx.service.registry.find(address) ?? ctx.sender(address, id);
			if (target)
				writeReceipt(
					store,
					e.messageId,
					target,
					"failed",
					"pool",
					`${peer?.name ?? e.peer} stayed offline; not delivered`,
				);
		}
	}
	// Every peer with something due: the oldest rows may all be a sleeper's.
	for (const machineId of store.outboxDuePeers(now)) flushSafe(ctx, machineId);
}

/** `flush` from a timer: a failure is logged, never an unhandled rejection. */
export function flushSafe(ctx: FedOutboxCtx, machineId: string) {
	flush(ctx, machineId).catch((e) =>
		ctx.log(`outbox for ${machineId} failed: ${(e as Error).message}`),
	);
}

/** Sends what waits for one peer, in batches; failures back off per message. */
export async function flush(ctx: FedOutboxCtx, machineId: string) {
	const peer = ctx.state.peers.get(machineId);
	if (peer?.link !== "tailnet" || ctx.stopped) return;
	if (peer.flushing) {
		peer.flushAgain = true;
		return;
	}
	peer.flushing = true;
	const { store } = ctx.service;
	try {
		for (;;) {
			const entries = store.outboxDue(machineId, Date.now(), 100);
			if (entries.length === 0) break;
			const batch: { entry: (typeof entries)[number]; message: Message }[] = [];
			for (const entry of entries) {
				const message = store.getMessage(entry.messageId);
				if (
					(parseSender(ctx, entry.sender)?.teamOperator ?? null) !==
					ctx.teamOperator(peer)
				) {
					for (const id of entry.targetIds)
						writeRemoteReceipt(ctx, peer, entry.messageId, {
							agentId: id,
							agentName: id,
							state: "refused",
							via: "pool",
							detail: "The destination operator changed",
							updatedAt: Date.now(),
						});
					store.outboxDone(machineId, entry.messageId);
					continue;
				}
				entry.targetIds = entry.targetIds.filter(
					(id) => !store.deliveryRevoked(entry.messageId, `${machineId}/${id}`),
				);
				if (message && entry.targetIds.length) batch.push({ entry, message });
				else store.outboxDone(machineId, entry.messageId);
			}
			if (batch.length === 0) continue;
			// While the batch is on the wire, a withdraw or edit would race the
			// peer's delivery: the queue refuses them until the answer is in.
			const sending = batch.map(({ message }) => message.id);
			store.outboxMarkSending(machineId, sending, true);
			try {
				let results: FrameResult[];
				try {
					results = await ctx.post(
						peer,
						batch.map(({ entry, message }) =>
							deliveryFrame(
								ctx,
								peer,
								message,
								entry.targetIds,
								parseSender(ctx, entry.sender) ?? storedSender(ctx, message),
							),
						),
					);
				} catch (e) {
					const error = (e as Error).message;
					ctx.failed(peer);
					for (const { entry } of batch) {
						store.outboxRetry(
							machineId,
							entry.messageId,
							Date.now() + backoff(ctx, entry.attempts),
							error,
						);
						markWaiting(ctx, peer, entry.messageId, entry.targetIds);
					}
					break;
				}
				ctx.heard(peer);
				for (const [i, { entry, message }] of batch.entries()) {
					const r = results[i];
					if (!r || typeof r !== "object") {
						store.outboxRetry(
							machineId,
							message.id,
							Date.now() + backoff(ctx, entry.attempts),
							"no answer",
						);
					} else if (r.ok) {
						store.outboxDone(machineId, message.id);
						applyReceipts(ctx, peer, message.id, r.receipts);
					} else if (PERMANENT.has(r.code)) {
						store.outboxDone(machineId, message.id);
						for (const id of entry.targetIds)
							writeRemoteReceipt(ctx, peer, message.id, {
								agentId: id,
								agentName: id,
								state: "refused",
								via: "pool",
								detail: `${peer.name} refused it: ${r.message}`,
								updatedAt: Date.now(),
							});
					} else {
						store.outboxRetry(
							machineId,
							message.id,
							Date.now() + backoff(ctx, entry.attempts),
							r.message,
						);
					}
				}
			} finally {
				store.outboxMarkSending(machineId, sending, false);
			}
		}
	} finally {
		peer.flushing = false;
		if (peer.flushAgain) {
			peer.flushAgain = false;
			setImmediate(() => flushSafe(ctx, machineId));
		}
	}
}

function backoff(_ctx: FedOutboxCtx, attempts: number) {
	return jitter(Math.min(1000 * 2 ** attempts, 60_000));
}

export function returnAlias(
	ctx: FedOutboxCtx,
	peer: string,
	thread: string,
	sender: string,
) {
	if (!ctx.stateRef.aliasSecret) {
		const store = ctx.service.store;
		store.metaSetOnce("team_return_secret", randomBytes(32).toString("hex"));
		ctx.stateRef.aliasSecret = store.metaGet("team_return_secret")!;
	}
	return (
		"return:" +
		createHmac("sha256", ctx.stateRef.aliasSecret)
			.update(JSON.stringify([peer, thread, sender]))
			.digest("hex")
	);
}

function deliveryFrame(
	ctx: FedOutboxCtx,
	peer: Peer,
	message: Message,
	targets: string[],
	from: FedSender,
): UpFrame {
	const {
		targetRevisions,
		teamOperator: _audience,
		...wireSender
	} = from as FedSender & {
		targetRevisions?: Record<string, number>;
		teamOperator?: string | null;
	};
	from = wireSender;
	const common = {
		type: "deliver" as const,
		targets,
		...(targetRevisions && { targetRevisions }),
		...replyFields(ctx, peer.machineId, message, targets, targetRevisions),
	};
	if (ctx.personalPeer(peer.node)) return { ...common, message, from };
	if (!ctx.teamPeer(peer.node))
		throw new RpcError("forbidden", "Peer access changed");
	const agent = ctx.service.registry.get(message.fromId);
	if (from.kind !== "agent")
		throw new RpcError("forbidden", "Team agents must send from a session");
	if (agent && ctx.service.registry.isShared(agent))
		return {
			...common,
			message: { ...message, to: targets.join(",") },
			from,
		};
	const id = returnAlias(ctx, peer.machineId, message.threadId, message.fromId);
	return {
		...common,
		message: {
			...message,
			fromId: id,
			fromName: "Personal agent",
			to: targets.join(","),
		},
		from: {
			kind: "agent",
			id,
			name: "Personal agent",
			harness: "unknown",
			project: null,
		},
	};
}

function replyFields(
	ctx: FedOutboxCtx,
	machineId: string,
	message: Message,
	targets: string[],
	revisions?: Record<string, number>,
) {
	if (!ctx.peerHas(machineId, REPLY_REFS)) return {};
	const store = ctx.service.store;
	const refs = store.replyRefs(message.id);
	const replyProof = message.replyTo
		? store.replyRefs(message.replyTo)?.[message.fromId]
		: undefined;
	if (refs) {
		for (const id of targets)
			store.requireReplyProof(
				message.id,
				`${machineId}/${id}`,
				revisions?.[id],
				ctx.teamOperator(ctx.state.peers.get(machineId)!),
			);
	}
	return {
		...(refs && {
			replyRefs: Object.fromEntries(
				targets.map((id) => [id, refs[`${machineId}/${id}`]!]),
			),
		}),
		...(replyProof && { replyProof }),
	};
}

/** The sender frame stored with an outbox entry. */
function parseSender(
	_ctx: FedOutboxCtx,
	raw: string | null,
): (FedSender & { teamOperator?: string | null }) | null {
	if (!raw) return null;
	try {
		const f = JSON.parse(raw) as FedSender;
		return f && (f.kind === "user" || f.kind === "agent") ? f : null;
	} catch {
		return null;
	}
}

/** Who sent an outbox message queued before senders were stored. */
function storedSender(ctx: FedOutboxCtx, message: Message): FedSender {
	if (message.fromId.startsWith("user:"))
		return {
			kind: "user",
			login: message.fromId.slice("user:".length),
			node: ctx.service.machine,
		};
	const agent = ctx.service.registry.from(message.fromId, message.fromName);
	return {
		kind: "agent",
		id: message.fromId,
		name: message.fromName,
		harness: agent?.harness ?? "unknown",
		project: agent?.project ?? null,
	};
}

/** Receipts still `queued` for a message say why it waits. */
export function markWaiting(
	ctx: FedOutboxCtx,
	peer: Peer,
	messageId: string,
	localIds: string[],
) {
	const detail = ctx.waiting(peer, peer.machineId);
	const current = new Map(
		ctx.service.store.receiptsFor(messageId).map((r) => [r.agentId, r]),
	);
	for (const id of localIds) {
		const address = `${peer.machineId}/${id}`;
		const r = current.get(address);
		if (r && r.state !== "queued") continue;
		writeRemoteReceipt(ctx, peer, messageId, {
			agentId: id,
			agentName: r?.agentName ?? id,
			state: "queued",
			via: "pool",
			detail,
			updatedAt: Date.now(),
		});
	}
}

function writeRemoteReceipt(
	ctx: FedOutboxCtx,
	peer: Peer,
	messageId: string,
	r: FedReceipt,
) {
	const address = `${peer.machineId}/${r.agentId}`;
	const shown = ctx.service.registry.find(address);
	const receipt: Receipt = {
		messageId,
		agentId: address,
		agentName: shown?.name ?? r.agentName,
		state: receiptLabel(r) === "unconfirmed" ? "unknown" : r.state,
		...(r.orderedDone && { orderedDone: true }),
		via: r.via,
		detail: r.detail,
		updatedAt: r.updatedAt,
		...(r.attempt ? { attempt: r.attempt } : {}),
		...(r.result !== undefined ? { result: r.result } : {}),
	};
	if (ctx.service.store.setReceipt(receipt))
		ctx.service.deliveries.settle(messageId, receipt);
}

/** Receipts a peer reported for one of this node's messages. */
export function applyReceipts(
	ctx: FedOutboxCtx,
	peer: Peer,
	messageId: string,
	raw: unknown,
) {
	if (!Array.isArray(raw)) return;
	// Only recipients this message was sent to on that machine.
	const sentTo = ctx.service.store.receiptIdsWithPrefix(
		messageId,
		`${peer.machineId}/`,
	);
	for (const item of raw.slice(0, 10_000)) {
		const r = item as FedReceipt;
		if (
			typeof r?.agentId !== "string" ||
			(r.agentId.includes("/") && !isLocalSubagentId(r.agentId)) ||
			!RECEIPT_STATES.has(r.state) ||
			!sentTo.has(`${peer.machineId}/${r.agentId}`)
		)
			continue;
		writeRemoteReceipt(ctx, peer, messageId, {
			agentId: r.agentId,
			agentName: clean(String(r.agentName ?? r.agentId), 200),
			state: r.state,
			...(r.state === "done" &&
				r.orderedDone === true && { orderedDone: true }),
			via: typeof r.via === "string" ? clean(r.via, 60) : null,
			detail: typeof r.detail === "string" ? clean(r.detail, 500) : null,
			updatedAt: Number(r.updatedAt) || Date.now(),
			...(Number.isInteger(r.attempt) && Number(r.attempt) > 0
				? { attempt: Math.min(Number(r.attempt), 1000) }
				: {}),
			...(typeof r.result === "string" ? { result: clean(r.result, 500) } : {}),
		});
	}
}

export function readyReceipt(
	ctx: FedOutboxCtx,
	peer: string,
	receipt: Receipt,
) {
	return (
		receipt.state !== "done" ||
		!ctx.service.store.hasOutgoingReply(
			peer,
			receipt.messageId,
			receipt.agentId,
		)
	);
}

/** Sends changed receipts of delivered copies back to their senders. */
export async function receiptTick(ctx: FedOutboxCtx) {
	// One pass at a time: a slow peer must not get a copy of the batch per tick.
	if (ctx.stopped || ctx.stateRef.sendingReceipts) return;
	ctx.stateRef.sendingReceipts = true;
	try {
		await sendReceipts(ctx);
	} finally {
		ctx.stateRef.sendingReceipts = false;
	}
}

export async function sendReceipts(ctx: FedOutboxCtx) {
	const now = Date.now();
	const tracked = ctx.service.store.tracked(now);
	if (tracked.length === 0) return;
	const byPeer = new Map<string, ReceiptUpdate[]>();
	for (const t of tracked) {
		const id = t.messageId;
		const peer = ctx.state.peers.get(t.machineId);
		if (
			!peer ||
			ctx.teamOperator(peer) !== ctx.service.store.originOperator(id)
		)
			continue;
		const targets = new Set(t.targets);
		const receipts = ctx.service.store
			.receiptsFor(id)
			.filter(
				(r) =>
					targets.has(r.agentId) &&
					!ctx.service.store.deliveryRevoked(id, r.agentId) &&
					ctx.readyReceipt(t.machineId, r),
			);
		const sig = receiptSig(receipts);
		if (sig === t.sig) continue;
		const receipts2 = ctx.peerHas(t.machineId, RECEIPTS2);
		const list = byPeer.get(t.machineId) ?? [];
		list.push({
			sig,
			frame: {
				type: "receipts",
				messageId: id,
				receipts: receipts.map((r) =>
					fedReceipt(r, receipts2, ctx.peerHas(t.machineId, UNKNOWN_RECEIPTS)),
				),
			},
		});
		byPeer.set(t.machineId, list);
	}
	await Promise.all(
		[...byPeer].map(async ([machineId, items]) => {
			const peer = ctx.state.peers.get(machineId);
			if (peer?.link !== "tailnet") return;
			try {
				await sendReceiptBatches(
					items,
					(frames) => ctx.post(peer, frames),
					(id, sig) => ctx.service.store.trackSig(id, sig),
				);
			} catch {
				// Sent again on the next tick.
			}
		}),
	);
}

/** What changed in a message's receipts, for the tracking signature. */
export function receiptSig(receipts: Receipt[]): string {
	return JSON.stringify(
		receipts.map((r) => [r.agentId, r.state, r.detail, r.attempt ?? 1]),
	);
}
