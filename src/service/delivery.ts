import { codexInputPosition } from "../harnesses/codex-queue.ts";
import { pidAlive } from "../processes.ts";
import { ownsSteering } from "../receipt-label.ts";
import { fail } from "../rpc.ts";
import type { PendingDelivery, Store } from "../store.ts";
import type { Agent, Message, Receipt, ReceiptState } from "../types.ts";
import { CLOSED_REQUEST_STATES, FINAL_STATES } from "../types.ts";
import type { EventBus } from "./events.ts";
import { isAddress, isRemote } from "./pool.ts";
import type { Registry } from "./registry.ts";
import type { Router } from "./router.ts";
import { conversationScope, inConversation } from "./session-history.ts";
import { newId } from "./util.ts";
import type { Waiters } from "./waiters.ts";

//@ verify
//@ ensures \result ==> state === "done"
function waitsForPeerReply(
	state: ReceiptState,
	addressedToPeer: boolean,
	orderedDone: boolean,
): boolean {
	return state === "done" && addressedToPeer && !orderedDone;
}

export function mayHavePendingPeerReply(r: Receipt) {
	return waitsForPeerReply(
		r.state,
		r.state === "done" && isAddress(r.agentId),
		r.orderedDone === true,
	);
}

//@ verify
//@ ensures state === "dead" || state === "expired" ==> \result === "dead"
//@ ensures state === "nacked" || state === "refused" || state === "withdrawn" || state === "unknown" ==> \result !== null
//@ ensures state === "done" && orderedDone ==> \result === "done"
//@ ensures state === "queued" || state === "sent" || state === "delivered" || state === "read" || state === "acked" || state === "held" ==> \result === null
function replyState(
	state: ReceiptState,
	addressedToPeer: boolean,
	orderedDone: boolean,
): ReceiptState | null {
	if (waitsForPeerReply(state, addressedToPeer, orderedDone)) return null;
	if (
		state === "nacked" ||
		state === "unknown" ||
		state === "withdrawn" ||
		state === "done" ||
		state === "refused"
	)
		return state;
	if (state === "dead" || state === "expired" || state === "failed")
		return "dead";
	return null;
}

export function terminalReplyEvent(receipt: Receipt) {
	return replyState(
		receipt.state,
		receipt.state === "done" && isAddress(receipt.agentId),
		receipt.orderedDone === true,
	);
}

export interface DeliveryConfig {
	tickMs: number;
	ackTimeoutMs: number;
	leaseMs: number;
	backoffMs: number;
	maxAttempts: number;
	ttlMs: number;
}

const DELIVERY_DEFAULTS: DeliveryConfig = {
	tickMs: 5000,
	ackTimeoutMs: 10 * 60_000,
	leaseMs: 30 * 60_000,
	backoffMs: 30_000,
	maxAttempts: 5,
	ttlMs: 24 * 3600_000,
};

const NOTICE_SENDER_ID = "system:pulsar";
const HANDED: ReadonlySet<ReceiptState> = new Set([
	"sent",
	"delivered",
	"read",
	"acked",
]);

export function generationOf(agent: Agent): string | null {
	if (agent.pid) return `pid:${agent.pid}`;
	return agent.meta.gen ? `gen:${agent.meta.gen}` : null;
}

export function canAck(agent: Agent): boolean {
	return agent.meta.acks === "1";
}

//@ verify
//@ ensures expectReply <==> \result !== 0
//@ ensures \result === 2 ==> recipients === 1 && !broadcast
//@ ensures expectReply && recipients === 1 && !broadcast ==> \result === 2
export function trackLevel(
	expectReply: boolean,
	recipients: number,
	broadcast: boolean,
): 0 | 1 | 2 {
	if (!expectReply) return 0;
	return recipients === 1 && !broadcast ? 2 : 1;
}

type RetryStep =
	| { step: "retry"; attempt: number }
	/** The sender waits for an answer, so the message fails. */
	| { step: "give-up" }
	| { step: "stop" };

/** What happens after delivery attempt number `attempt` did not work. */
//@ verify
//@ ensures \result.step === "retry" <==> Number.isSafeInteger(attempt) && Number.isSafeInteger(max) && 0 <= attempt && attempt < max
//@ ensures \result.step === "retry" ==> \result.attempt === attempt + 1 && \result.attempt <= max
//@ ensures \result.step === "give-up" ==> tracked === 2
//@ ensures \result.step === "stop" ==> tracked !== 2
function nextAttempt(
	attempt: number,
	max: number,
	tracked: 0 | 1 | 2,
): RetryStep {
	if (
		Number.isSafeInteger(attempt) &&
		Number.isSafeInteger(max) &&
		0 <= attempt &&
		attempt < max
	)
		return { step: "retry", attempt: attempt + 1 };
	return tracked === 2 ? { step: "give-up" } : { step: "stop" };
}

export class Deliveries {
	readonly config: DeliveryConfig;
	private readonly store: Store;
	private readonly registry: Registry;
	private readonly router: Router;
	private readonly waiters: Waiters;
	private readonly events: EventBus;
	private inFlight = new Set<string>();

	constructor(deps: {
		store: Store;
		registry: Registry;
		router: Router;
		waiters: Waiters;
		events: EventBus;
		config?: Partial<DeliveryConfig>;
	}) {
		this.store = deps.store;
		this.registry = deps.registry;
		this.router = deps.router;
		this.waiters = deps.waiters;
		this.events = deps.events;
		this.config = { ...DELIVERY_DEFAULTS, ...deps.config };
	}

	private backoff(attempt: number): number {
		const base = this.config.backoffMs * 2 ** Math.max(0, attempt - 2);
		const capped = Math.min(base, 10 * 60_000);
		return Math.round(capped * (0.8 + Math.random() * 0.4));
	}

	private dueAfterHandoff(
		tracked: 1 | 2,
		createdAt: number,
		agent: Agent,
		now: number,
	): number | null {
		if (tracked !== 2) return null;
		if (canAck(agent)) return now + this.config.ackTimeoutMs;
		return createdAt + this.config.ttlMs;
	}

	handedOff(message: Message, agent: Agent, receipt: Receipt) {
		if (
			!message.tracked ||
			ownsSteering(receipt.via) ||
			receipt.via?.startsWith("codex-queue")
		)
			return;
		if (!HANDED.has(receipt.state)) {
			const p = this.store.pendingDelivery(message.id, agent.id);
			if (!p || p.receipt.state !== receipt.state) return;
			if (
				receipt.state !== "queued" &&
				receipt.state !== "held" &&
				(p.receipt.attempt ?? 1) === 1
			)
				return;
			if (receipt.state === "queued" && p.queuedAction === "retry") {
				this.failedRetry(p, agent);
				return;
			}
			this.store.setDelivery(message.id, agent.id, {
				dueAt: p.tracked === 2 ? p.createdAt + this.config.ttlMs : null,
			});
			return;
		}
		const now = Date.now();
		this.store.setDelivery(message.id, agent.id, {
			deliveredGen: generationOf(agent) ?? "",
			resumeKey:
				conversationScope(agent) === undefined
					? (agent.meta.resumeKey ?? null)
					: undefined,
			dueAt: this.dueAfterHandoff(
				message.tracked,
				message.createdAt,
				agent,
				now,
			),
		});
	}

	/** A retry push that fails uses up an attempt, so that retries end. */
	private failedRetry(p: PendingDelivery, agent: Agent) {
		const { messageId, detail } = p.receipt;
		const max = this.config.maxAttempts;
		const next = nextAttempt(p.receipt.attempt ?? 1, max, p.tracked);
		if (next.step === "retry") {
			const { attempt } = next;
			this.store.setReceipt(
				{ ...p.receipt, attempt, updatedAt: Date.now() },
				undefined,
				"retry",
			);
			this.store.setDelivery(messageId, agent.id, {
				dueAt: Date.now() + this.backoff(attempt),
			});
		} else if (next.step === "give-up") {
			this.finish(
				messageId,
				agent,
				"dead",
				`gave up after ${max} attempts: ${(detail ?? "push failed").replace(", will retry", "")}`,
			);
		} else {
			this.store.setReceipt({
				...p.receipt,
				detail: `push failed after ${max} attempts, waits in the inbox`,
				updatedAt: Date.now(),
			});
			this.store.setDelivery(messageId, agent.id, {
				dueAt: null,
				queuedAction: "wait",
			});
		}
	}

	readFromInbox(agent: Agent, messages: Message[]) {
		for (const m of messages) {
			if (!m.tracked) continue;
			const r = this.store.receipt(m.id, agent.id);
			if (r) this.handedOff(m, agent, r);
		}
	}

	gone(agent: Agent) {
		if (this.registry.closed || isRemote(agent)) return;
		for (const p of this.store.pendingFor(agent.id)) {
			if (
				!inConversation(agent, p.resumeKey) ||
				!HANDED.has(p.receipt.state) ||
				ownsSteering(p.receipt.via)
			)
				continue;
			this.store.setReceipt({
				...p.receipt,
				detail: `waiting for ${agent.name} to come back (attempt ${p.receipt.attempt ?? 1} reached it before it stopped)`,
				updatedAt: Date.now(),
			});
			this.store.setDelivery(p.receipt.messageId, agent.id, {
				dueAt: p.tracked === 2 ? p.createdAt + this.config.ttlMs : null,
			});
		}
	}

	async back(agent: Agent) {
		if (this.registry.closed || isRemote(agent)) return;
		const scope = conversationScope(agent);
		const key = scope === undefined ? agent.meta.resumeKey : scope;
		if (key) {
			const migrate = ({
				messageId,
				agentId: from,
			}: Pick<Receipt, "messageId" | "agentId">) => {
				if (from === agent.id) return;
				const old = this.registry.get(from);
				if (
					old &&
					old.status !== "gone" &&
					(scope === undefined || conversationScope(old) === key)
				)
					return;
				this.store.moveReceipt(messageId, from, agent.id, agent.name);
			};
			if (scope !== undefined)
				for (const receipt of this.store.waitingByResumeKey(key))
					migrate(receipt);
			for (const p of this.store.pendingByResumeKey(key))
				if (!ownsSteering(p.receipt.via)) migrate(p.receipt);
		}
		const gen = generationOf(agent);
		for (const listed of this.store.pendingFor(agent.id)) {
			const p = this.fresh(listed);
			if (
				!p ||
				!inConversation(agent, p.resumeKey) ||
				ownsSteering(p.receipt.via) ||
				!HANDED.has(p.receipt.state) ||
				p.deliveredGen === null
			)
				continue;
			if (gen === null || p.deliveredGen === gen) this.restore(p, agent);
			else await this.redeliver(p, agent, `${agent.name} restarted`);
		}
	}

	private fresh(p: PendingDelivery): PendingDelivery | null {
		return this.store.pendingDelivery(p.receipt.messageId, p.receipt.agentId);
	}

	private restore(p: PendingDelivery, agent: Agent) {
		const { messageId } = p.receipt;
		if (p.receipt.detail?.includes("to come back"))
			this.store.setReceipt({
				...p.receipt,
				detail: null,
				updatedAt: Date.now(),
			});
		const now = Date.now();
		const dueAt =
			p.receipt.state !== "acked"
				? this.dueAfterHandoff(p.tracked, p.createdAt, agent, now)
				: p.tracked === 2
					? (p.ackedAt ?? now) + this.config.leaseMs
					: null;
		this.store.setDelivery(messageId, agent.id, { dueAt });
	}

	private async redeliver(p: PendingDelivery, agent: Agent, why: string) {
		const { messageId } = p.receipt;
		const now = this.store.receipt(messageId, agent.id);
		if (
			!now ||
			FINAL_STATES.has(now.state) ||
			(now.attempt ?? 1) !== (p.receipt.attempt ?? 1)
		)
			return;
		const max = this.config.maxAttempts;
		const next = nextAttempt(p.receipt.attempt ?? 1, max, p.tracked);
		if (next.step !== "retry") {
			if (next.step === "give-up")
				this.finish(
					messageId,
					agent,
					"dead",
					`gave up after ${max} attempts: ${why}`,
				);
			else this.store.setDelivery(messageId, agent.id, { dueAt: null });
			return;
		}
		const { attempt } = next;
		this.store.setReceipt({
			...p.receipt,
			state: "queued",
			attempt,
			via: null,
			detail: `redelivering after ${why}, attempt ${attempt} of ${max}`,
			updatedAt: Date.now(),
		});
		this.store.setDelivery(messageId, agent.id, {
			ackedAt: null,
			dueAt: null,
		});
		await this.pushAttempt(messageId, agent, attempt, why);
	}

	private async pushAttempt(
		messageId: string,
		agent: Agent,
		attempt: number,
		why: string,
	) {
		const key = `${messageId}\u0000${agent.id}`;
		if (this.inFlight.has(key) || this.registry.closed) return;
		const message = this.store.getMessage(messageId);
		if (!message) return;
		const blocked = this.router.inboundBlock(message, agent);
		if (blocked?.state === "refused") {
			this.finish(messageId, agent, "refused", blocked.detail);
			return;
		}
		if (blocked) {
			const p = this.store.pendingDelivery(messageId, agent.id);
			if (!p) return;
			const held: Receipt = {
				...p.receipt,
				state: "held",
				via: null,
				detail: blocked.detail,
				updatedAt: Date.now(),
			};
			this.store.setReceipt(held);
			this.handedOff(message, agent, held);
			return;
		}
		this.inFlight.add(key);
		try {
			const sender = this.registry.senderOf(message);
			const r = await this.router.push(
				{
					...message,
					attempt,
					maxAttempts: this.config.maxAttempts,
					redeliveryReason: why,
				},
				sender,
				agent,
			);
			this.handedOff(message, agent, r);
		} finally {
			this.inFlight.delete(key);
		}
	}

	finishAcpSteer(
		agent: Agent,
		messageId: string,
		outcome: "injected" | "later" | "uncertain",
	) {
		const r = this.store.receipt(messageId, agent.id);
		const owner = this.store.acpSteerOwner(messageId, agent.id);
		if (
			!r ||
			!owner ||
			owner !== (agent.meta.acpSteerOwner ?? agent.meta.acpPiOwner)
		)
			return;
		if (outcome === "uncertain") {
			this.uncertainAcpSteer(r);
			return;
		}
		const receipt: Receipt = {
			...r,
			state: "delivered",
			via: outcome === "later" ? "acp" : "acp-steer",
			detail:
				outcome === "later"
					? agent.harness === "dirac"
						? "Dirac confirmed the whisper in a later turn"
						: "Pi consumed the message in a later turn"
					: null,
			updatedAt: Date.now(),
		};
		this.store.setReceipt(receipt);
		this.store.setDelivery(messageId, agent.id, { dueAt: null });
		const message = this.store.getMessage(messageId);
		if (message) this.handedOff(message, agent, receipt);
	}

	private uncertainAcpSteer(receipt: Receipt) {
		this.finish(
			receipt.messageId,
			{ id: receipt.agentId, name: receipt.agentName },
			"unknown",
			receipt.agentId.startsWith("dirac:")
				? "Dirac did not confirm the whisper. Delivery is unknown. Pulsar will not resend it."
				: "Pi could no longer confirm the message; delivery is unknown",
		);
	}

	private reconcilingProvider = false;

	private async reconcileProviderDeliveries(now: number) {
		if (this.reconcilingProvider) return;
		this.reconcilingProvider = true;
		try {
			await Promise.all(
				this.store
					.dueProviderDeliveries(now)
					.map(async ({ receipt, identity, createdAt }) => {
						if (this.router.activeHandoff(receipt.agentId, receipt.messageId))
							return;
						if ((await codexInputPosition(identity)) >= 0) {
							this.store.confirmProviderDelivery(receipt, identity, Date.now());
							return;
						}
						if (this.registry.closed) return;
						const expired = now - createdAt >= this.config.ttlMs;
						this.store.recheckProviderDelivery(
							receipt,
							identity,
							expired ? null : now + 30_000,
						);
						if (
							expired &&
							this.store.receipt(receipt.messageId, receipt.agentId)?.state ===
								"sent"
						)
							this.finish(
								receipt.messageId,
								{ id: receipt.agentId, name: receipt.agentName },
								"unknown",
								"Delivery unknown: Codex did not confirm the input in its conversation.",
							);
					}),
			);
		} finally {
			this.reconcilingProvider = false;
		}
	}

	async tick(now = Date.now()) {
		if (this.registry.closed) return;
		void this.reconcileProviderDeliveries(now).catch(() => {});
		for (const { receipt, owner } of this.store.pendingAcpSteers(now)) {
			const agent = this.registry.get(receipt.agentId);
			const pid = Number(owner.split(".", 1)[0]);
			const sameOwner =
				agent &&
				agent.status !== "gone" &&
				(agent.meta.acpSteerOwner ?? agent.meta.acpPiOwner) === owner;
			if (
				(agent && agent.status !== "gone" && !sameOwner) ||
				!Number.isSafeInteger(pid) ||
				pid <= 1 ||
				!pidAlive(pid) ||
				(!sameOwner && now >= receipt.updatedAt + this.config.ttlMs)
			)
				this.uncertainAcpSteer(receipt);
			else
				this.store.setDelivery(receipt.messageId, receipt.agentId, {
					dueAt: now + 5_000,
				});
		}
		for (const listed of this.store.dueDeliveries(now)) {
			if (this.registry.closed) return;
			const p = this.fresh(listed);
			if (
				!p ||
				p.dueAt === null ||
				p.dueAt > now ||
				ownsSteering(p.receipt.via)
			)
				continue;
			const { messageId, agentId } = p.receipt;
			const agent = this.registry.get(agentId);
			const live =
				!!agent &&
				agent.status !== "gone" &&
				inConversation(agent, p.resumeKey);
			if (p.tracked === 2 && now >= p.createdAt + this.config.ttlMs) {
				this.finish(
					messageId,
					agent ?? { id: agentId, name: p.receipt.agentName },
					"expired",
					live
						? "not done in time"
						: `${p.receipt.agentName} did not come back in time`,
				);
				continue;
			}
			const ttlDue = p.tracked === 2 ? p.createdAt + this.config.ttlMs : null;
			if (!agent || !live) {
				this.store.setDelivery(messageId, agentId, {
					dueAt: ttlDue,
					queuedAction: "wait",
				});
				continue;
			}
			const state = p.receipt.state;
			if (state === "queued") {
				if (p.queuedAction === "retry")
					await this.pushAttempt(
						messageId,
						agent,
						p.receipt.attempt ?? 2,
						"a retry",
					);
				else this.store.setDelivery(messageId, agentId, { dueAt: ttlDue });
			} else if (state === "acked" && p.tracked === 2) {
				const leaseEnd = (p.ackedAt ?? now) + this.config.leaseMs;
				if (now >= leaseEnd)
					await this.redeliver(
						p,
						agent,
						`no done or reply within ${Math.round(this.config.leaseMs / 1000)}s of the ack`,
					);
				else this.store.setDelivery(messageId, agentId, { dueAt: leaseEnd });
			} else if (HANDED.has(state) && p.tracked === 2 && canAck(agent)) {
				if (agent.status === "busy")
					this.store.setDelivery(messageId, agentId, {
						dueAt: now + this.config.ackTimeoutMs,
					});
				else await this.redeliver(p, agent, "no ack");
			} else this.store.setDelivery(messageId, agentId, { dueAt: ttlDue });
		}
		this.store.clearFinalDue();
	}

	private finish(
		messageId: string,
		agent: Pick<Agent, "id" | "name">,
		state: "dead" | "expired" | "nacked" | "unknown" | "refused",
		detail: string,
		result: string | null = null,
	) {
		const current = this.store.receipt(messageId, agent.id);
		const r: Receipt = {
			messageId,
			agentId: agent.id,
			agentName: agent.name,
			state,
			via: null,
			detail,
			updatedAt: Date.now(),
			attempt: current?.attempt ?? 1,
			result,
		};
		if (!this.store.setReceipt(r)) return;
		this.store.setDelivery(messageId, agent.id, { dueAt: null });
		this.settle(messageId, r);
	}

	settle(messageId: string, receipt: Receipt) {
		const event = terminalReplyEvent(receipt);
		if (!event) return;
		const message = this.store.getMessage(messageId);
		if (message?.tracked !== 2) return;
		if (this.store.originOf(messageId)) return;
		this.waiters.resolveReplyWaiters(messageId, {
			event,
			receipt,
		});
		if (event !== "dead" && event !== "withdrawn") return;
		const sender = this.registry.get(message.fromId);
		if (!sender || sender.status === "gone" || isRemote(sender)) return;
		void this.notice(message, receipt, sender);
	}

	private async notice(message: Message, receipt: Receipt, sender: Agent) {
		const note: Message = {
			id: newId("m"),
			threadId: message.threadId,
			fromId: NOTICE_SENDER_ID,
			fromName: "pulsar",
			to: sender.id,
			body:
				receipt.state === "withdrawn"
					? `Your message ${message.id} to ${receipt.agentName} was withdrawn by the operator before it arrived. It said: ${message.body.slice(0, 200)}`
					: `Your message ${message.id} to ${receipt.agentName} was not done: ${receipt.state === "dead" ? "gave up" : receipt.state} (${receipt.detail ?? "no reason"}). It said: ${message.body.slice(0, 200)}`,
			priority: "fyi",
			replyTo: null,
			expectReply: false,
			createdAt: Date.now(),
		};
		this.store.addAddressedMessage(note, [sender.id]);
		this.events.emit("message", { message: note, recipients: [sender.name] });
		const from: Agent = {
			...this.registry.operator(),
			id: NOTICE_SENDER_ID,
			name: "pulsar",
			harness: "pulsar",
			activity: null,
		};
		await this.router.deliver(note, from, sender);
	}

	private mine(me: Agent, messageId: string): Receipt {
		const r = this.store.receipt(messageId, me.id);
		if (
			!r ||
			this.store.deliveryRevoked(messageId, me.id) ||
			!inConversation(me, this.store.receiptResumeKey(messageId, me.id))
		)
			fail("not_found", `no message ${messageId} for you`);
		return r;
	}

	ack(me: Agent, messageId: string) {
		const r = this.mine(me, messageId);
		if (FINAL_STATES.has(r.state) && r.state !== "unknown")
			return { ok: true, state: r.state };
		const now = Date.now();
		this.store.setReceipt({
			...r,
			state: "acked",
			via: "agent",
			detail: null,
			updatedAt: now,
		});
		const m = this.store.getMessage(messageId);
		this.store.setDelivery(messageId, me.id, {
			ackedAt: now,
			deliveredGen: r.state === "queued" ? (generationOf(me) ?? "") : undefined,
			dueAt:
				m?.tracked === 2 && r.state !== "unknown"
					? now + this.config.leaseMs
					: null,
		});
		return { ok: true, state: "acked" as const };
	}

	markDone(me: Agent, messageId: string) {
		const r = this.mine(me, messageId);
		if (r.state === "done") return { ok: true, state: r.state };
		if (CLOSED_REQUEST_STATES.has(r.state))
			fail("conflict", "this request is closed");
		const receipt: Receipt = {
			...r,
			state: "done",
			via: "agent",
			detail: null,
			updatedAt: Math.max(Date.now(), r.updatedAt),
		};
		if (!this.store.setReceipt(receipt)) return { ok: true, state: r.state };
		this.store.setDelivery(messageId, me.id, { dueAt: null });
		if (r.state !== "replied") this.settle(messageId, receipt);
		return { ok: true, state: "done" as const };
	}

	unconfirmed(me: Agent, messageId: string, reason: string) {
		const receipt = this.mine(me, messageId);
		if (FINAL_STATES.has(receipt.state))
			return { ok: true, state: receipt.state };
		this.finish(messageId, me, "unknown", `Delivery unknown: ${reason}`);
		return { ok: true, state: "unknown" as const };
	}

	async nack(me: Agent, messageId: string, reason: string, retry: boolean) {
		const r = this.mine(me, messageId);
		if (FINAL_STATES.has(r.state)) return { ok: true, state: r.state };
		const message = this.store.getMessage(messageId);
		if (retry) {
			const next = nextAttempt(
				r.attempt ?? 1,
				this.config.maxAttempts,
				message?.tracked ?? 0,
			);
			if (next.step !== "retry") {
				if (next.step === "stop") return { ok: true, state: r.state };
				this.finish(
					messageId,
					me,
					"dead",
					`gave up after ${this.config.maxAttempts} attempts: ${reason}`,
				);
				return { ok: true, state: "dead" as const };
			}
			const { attempt } = next;
			this.store.setReceipt(
				{
					...r,
					state: "queued",
					attempt,
					via: "agent",
					detail: `declined for now (${reason}); retry ${attempt} of ${this.config.maxAttempts}`,
					updatedAt: Date.now(),
				},
				undefined,
				"retry",
			);
			this.store.setDelivery(messageId, me.id, {
				ackedAt: null,
				dueAt: Date.now() + this.backoff(attempt),
			});
			if (message && !message.tracked) this.store.setTracked(messageId, 1);
			return { ok: true, state: "queued" as const };
		}
		this.finish(messageId, me, "nacked", `declined: ${reason}`, reason);
		return { ok: true, state: "nacked" as const };
	}
}
