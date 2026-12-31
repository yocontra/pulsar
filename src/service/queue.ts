import type {
	QueueActResult,
	QueueItem,
	QueueList,
	QueueState,
} from "../http/wire.ts";
import { ownsSteering } from "../receipt-label.ts";
import { fail, refuse } from "../rpc.ts";
import type { Store } from "../store.ts";
import type { Agent, Message, Receipt } from "../types.ts";
import type { Acting } from "./acting.ts";
import { authorize } from "./authorize.ts";
import { type Principal, principalLabel } from "./caller.ts";
import type { Deliveries } from "./delivery.ts";
import type { EventBus } from "./events.ts";
import { LIMITS } from "./limits.ts";
import {
	isLocalSubagentId,
	isRemote,
	type RemoteQueueAct,
	splitAddress,
	splitSubagentId,
} from "./pool.ts";
import type { Registry } from "./registry.ts";
import {
	NATIVE_AWAIT_PROMPT,
	NATIVE_STEER,
	NEXT_TURN,
	type Router,
	URGENT_HANDOFF,
} from "./router.ts";
import { conversationScope, inConversation } from "./session-history.ts";
import type { PushMessage } from "./util.ts";
import { defined } from "./util.ts";

export type QueueAction = RemoteQueueAct["action"];

const WAITING = new Set(["queued", "held"]);

const WHY = {
	handed:
		"It's with the session already and lands when the current turn ends. Stop the turn to have it land now.",
	providerOwns:
		"The provider controls delivery of this message. It cannot be edited, withdrawn, or sent again from Pulsar.",
	notMine: "You can edit only your own messages.",
	noPush:
		"This agent cannot take it now. It reads the message at its next turn.",
	noWake:
		"No turn is active and Pulsar cannot wake this session. Send any prompt in its terminal, or run `pulsar wake` there.",
	sendingNow: "Pulsar already sends this message now.",
	gone: "The agent is offline.",
	offline: "Its machine is offline. The message goes when the machine is back.",
	elsewhere: "It already reached another recipient.",
	left: "It already left for that machine.",
	otherConversation: "The message waits for a different conversation.",
	notWaiting: "It is no longer waiting for this agent.",
} as const;

// Why a message waits, by state, when its receipt gives no reason.
const WAITS: Partial<Record<QueueState, string>> = {
	held: "It is held until the agent can take it.",
	retrying: "Pulsar will try to deliver it again.",
};

function sentence(text: string): string {
	const t = text.trim();
	const s = t.charAt(0).toUpperCase() + t.slice(1);
	return /[.!?…]$/.test(s) ? s : `${s}.`;
}

export class Queue {
	private readonly store: Store;
	private readonly registry: Registry;
	private readonly router: Router;
	private readonly deliveries: Deliveries;
	private readonly acting: Acting;
	private readonly resolveChild: (
		id: string,
		as: Principal,
	) => Promise<Agent | undefined>;
	private busySince = new Map<string, number>();
	private readonly events: EventBus;
	private off: (() => void) | null = null;
	private readonly started = Date.now();

	constructor(deps: {
		store: Store;
		registry: Registry;
		router: Router;
		deliveries: Deliveries;
		events: EventBus;
		acting: Acting;
		resolveChild: Queue["resolveChild"];
	}) {
		this.store = deps.store;
		this.registry = deps.registry;
		this.router = deps.router;
		this.deliveries = deps.deliveries;
		this.acting = deps.acting;
		this.resolveChild = deps.resolveChild;
		this.events = deps.events;
		for (const action of ["withdraw", "promote"] as const)
			this.acting.register(`queue.${action}`, async ({ user, agent, params }) =>
				this.apply(user, agent!, messageIdOf(params), action, {
					verified: true,
				}),
			);
	}

	start() {
		if (this.off) return;
		this.off = this.events.on("agent:status", ({ agentId, to, at }) => {
			if (to === "busy") this.busySince.set(agentId, at);
			else {
				this.busySince.delete(agentId);
				const agent = this.registry.get(agentId);
				if (agent && (to === "idle" || to === "unknown"))
					void this.router.releaseNextTurn(agent);
			}
		});
	}

	stop() {
		this.off?.();
		this.off = null;
		this.busySince.clear();
	}

	private target(id: string, user: Principal) {
		return (
			this.registry.find(id) ??
			(splitSubagentId(id) ? this.resolveChild(id, user) : undefined)
		);
	}

	async list(p: Principal, agentId: string): Promise<QueueList> {
		authorize(p, "transcript.read", agentId);
		const agent = await this.target(agentId, p);
		if (!agent) fail("not_found", `no agent ${agentId}`);
		if (!isRemote(agent))
			return { agentId: agent.id, items: this.local(p, agent) };
		const items = this.outbox(p, agent);
		const remote = this.registry.pool?.queue;
		if (!remote)
			return {
				agentId: agent.id,
				items,
				partial:
					"Messages that wait on the agent's machine could not be loaded. This machine has no link to it.",
				partialCode: "no_links",
			};
		try {
			const home = await remote.list(agent.id, p);
			return { agentId: agent.id, items: sortItems([...items, ...home]) };
		} catch {
			return {
				agentId: agent.id,
				items,
				...machineSilent(agent.machine),
			};
		}
	}

	async act(
		p: Principal,
		agentId: string,
		messageId: string,
		action: QueueAction,
		opts: { body?: string; assertion?: unknown } = {},
	): Promise<QueueActResult> {
		const agent = await this.target(agentId, p);
		if (!agent) fail("not_found", `no agent ${agentId}`);
		if (action === "edit") checkBody(opts.body);
		const parts = isRemote(agent) ? splitAddress(agent.id) : null;
		if (parts && this.store.outboxIsSending(parts.machineId, messageId))
			refuse("conflict", WHY.left);
		if (parts && this.inOutbox(parts.machineId, messageId, parts.localId)) {
			const message = this.message(messageId);
			if (isMine(p, message)) authorize(p, "send");
			else if (action === "edit") refuse("forbidden", WHY.notMine);
			else authorize(p, `queue.${action}`, agent.id);
			return {
				ok: true,
				receipt: this.applyOutbox(p, agent, message, action, opts.body),
			};
		}
		if (!parts) {
			const message = this.message(messageId);
			if (isMine(p, message)) {
				authorize(p, "send");
				return {
					ok: true,
					receipt: await this.apply(p, agent.id, messageId, action, {
						body: opts.body,
						verified: p.kind === "human" && p.verified === true,
					}),
				};
			}
		} else if (opts.assertion === undefined) {
			authorize(p, "send");
			const remote = this.registry.pool?.queue;
			if (!remote) fail("unsupported", "this daemon has no pool links");
			const receipt = await remote.act(
				agent.id,
				{
					messageId,
					action,
					...defined({ body: opts.body }),
				},
				p,
			);
			if (action === "edit" && this.store.getMessage(messageId))
				this.store.setMessageBody(messageId, opts.body!.trim());
			return { ok: true, receipt };
		}
		if (action === "edit") refuse("forbidden", WHY.notMine);
		const receipt = (await this.acting.run(
			p,
			`queue.${action}`,
			{ agent: agent.id },
			{ messageId },
			opts.assertion,
		)) as Receipt | null;
		return { ok: true, receipt };
	}

	async relayed(
		user: Principal,
		agentId: string,
		req: RemoteQueueAct,
	): Promise<Receipt | null> {
		if (
			splitAddress(agentId) ||
			(!isLocalSubagentId(agentId) && !this.registry.get(agentId))
		)
			fail("not_found", `no agent ${agentId}`);
		const message = this.message(req.messageId);
		if (!isMine(user, message))
			refuse(
				"forbidden",
				"This is another person's message. Confirm it's you, then try again.",
			);
		if (req.action === "edit") checkBody(req.body);
		authorize(user, "send");
		return this.apply(user, agentId, req.messageId, req.action, {
			body: req.body,
			verified: false,
		});
	}

	local(p: Principal, agent: Agent): QueueItem[] {
		const items: QueueItem[] = [];
		const pushable = this.canPromote(agent);
		for (const { message, receipt, dueAt, queuedAction } of this.store.queueFor(
			agent.id,
			undefined,
			conversationScope(agent),
		)) {
			const mine = isMine(p, message);
			let state: QueueState;
			if (receipt.state === "sent") {
				const providerOwns = ownsSteering(receipt.via);
				if (!providerOwns && !this.waitsForIdle(agent, message, receipt))
					continue;
				const reason = providerOwns ? WHY.providerOwns : WHY.handed;
				items.push(
					this.item(agent.id, message, receipt, mine, {
						state: providerOwns ? "steering" : "idle",
						where: "home",
						dueAt: null,
						withdraw: reason,
						promote: reason,
						edit: mine ? reason : WHY.notMine,
					}),
				);
				continue;
			}
			if (receipt.state === "held") state = "held";
			else if (receipt.via === NEXT_TURN || receipt.via === NATIVE_AWAIT_PROMPT)
				state = "idle";
			else if (receipt.via === NATIVE_STEER) state = "steering";
			else if (queuedAction === "retry" && dueAt !== null) state = "retrying";
			else state = "next-turn";
			const editable = mine && this.editable(message);
			items.push(
				this.item(agent.id, message, receipt, mine, {
					state,
					where: "home",
					dueAt: state === "retrying" ? dueAt : null,
					...(this.sendingNow(agent, receipt)
						? { promote: WHY.sendingNow }
						: pushable
							? {}
							: { promote: this.whyNoPromote(agent) }),
					...(editable ? {} : { edit: mine ? WHY.elsewhere : WHY.notMine }),
				}),
			);
		}
		return items;
	}

	outbox(p: Principal, agent: Agent): QueueItem[] {
		const parts = splitAddress(agent.id);
		if (!parts) return [];
		const link = this.registry.pool?.machine(parts.machineId)?.link;
		const items: QueueItem[] = [];
		for (const e of this.store.outboxFor(parts.machineId)) {
			if (!e.targetIds.includes(parts.localId)) continue;
			const message = this.store.getMessage(e.messageId);
			if (!message) continue;
			const receipt = this.store.receipt(message.id, agent.id) ?? {
				messageId: message.id,
				agentId: agent.id,
				agentName: agent.name,
				state: "queued" as const,
				via: "pool",
				detail: null,
				updatedAt: e.createdAt,
			};
			const mine = isMine(p, message);
			const online = link === "tailnet";
			items.push(
				this.item(agent.id, message, receipt, mine, {
					state: online ? "sending" : "offline",
					where: "outbox",
					dueAt: online ? e.nextAttemptAt : null,
					...(online ? {} : { promote: WHY.offline }),
					...(mine && this.editable(message)
						? {}
						: { edit: mine ? WHY.elsewhere : WHY.notMine }),
				}),
			);
		}
		return items;
	}

	async apply(
		user: Principal,
		agentId: string,
		messageId: string,
		action: QueueAction,
		opts: { body?: string; verified: boolean },
	): Promise<Receipt | null> {
		const agent = isLocalSubagentId(agentId)
			? await this.target(agentId, user)
			: this.registry.get(agentId);
		if (!agent || isRemote(agent)) fail("not_found", `no agent ${agentId}`);
		const message = this.message(messageId);
		const current = this.store.receipt(messageId, agent.id);
		if (this.router.activeHandoff(agentId, messageId))
			refuse("conflict", WHY.handed);
		if (
			!inConversation(agent, this.store.receiptResumeKey(messageId, agent.id))
		)
			refuse("conflict", WHY.otherConversation);
		if (!current || !WAITING.has(current.state))
			refuse(
				"conflict",
				current?.state === "sent"
					? ownsSteering(current.via)
						? WHY.providerOwns
						: WHY.handed
					: WHY.notWaiting,
			);
		this.audit(user, `queue.${action}`, agent.id, messageId);
		switch (action) {
			case "withdraw": {
				if (
					!this.store.withdrawReceipt(
						messageId,
						agent.id,
						`withdrawn by ${operatorName(user)}`,
						Date.now(),
					)
				)
					refuse("conflict", WHY.notWaiting);
				const r = this.store.receipt(messageId, agent.id);
				if (r) this.deliveries.settle(messageId, r);
				return r;
			}
			case "promote": {
				// A repeat must not restart the wait for the hook.
				if (this.sendingNow(agent, current)) return current;
				if (!this.canPromote(agent))
					refuse("unsupported", this.whyNoPromote(agent));
				const sender = this.registry.senderOf(message);
				const attempt = current.attempt ?? 1;
				const push: PushMessage = {
					...message,
					priority: "urgent",
					...(attempt > 1
						? {
								attempt,
								maxAttempts: this.deliveries.config.maxAttempts,
							}
						: {}),
				};
				const r = await this.router.push(push, sender, agent);
				if (message.tracked) this.deliveries.handedOff(message, agent, r);
				return r;
			}
			case "edit": {
				if (!isMine(user, message)) refuse("forbidden", WHY.notMine);
				if (!this.editable(message)) refuse("conflict", WHY.elsewhere);
				this.store.setMessageBody(messageId, opts.body!.trim());
				if (!opts.verified) this.registry.unverifyMessage(messageId);
				return this.store.receipt(messageId, agent.id);
			}
		}
	}

	private applyOutbox(
		user: Principal,
		agent: Agent,
		message: Message,
		action: QueueAction,
		body: string | undefined,
	): Receipt | null {
		const parts = splitAddress(agent.id)!;
		this.audit(user, `queue.${action}`, agent.id, message.id);
		switch (action) {
			case "withdraw": {
				if (
					!this.store.outboxDropTarget(
						parts.machineId,
						message.id,
						parts.localId,
					)
				)
					refuse("conflict", WHY.left);
				const r: Receipt = {
					messageId: message.id,
					agentId: agent.id,
					agentName: agent.name,
					state: "withdrawn",
					via: "operator",
					detail: `withdrawn by ${operatorName(user)}`,
					updatedAt: Date.now(),
				};
				this.store.setReceipt(r);
				this.deliveries.settle(message.id, r);
				return this.store.receipt(message.id, agent.id);
			}
			case "promote": {
				const link = this.registry.pool?.machine(parts.machineId)?.link;
				if (link !== "tailnet") refuse("unreachable", WHY.offline);
				this.registry.pool?.queue?.wake(parts.machineId);
				return this.store.receipt(message.id, agent.id);
			}
			case "edit": {
				if (!this.editable(message)) refuse("conflict", WHY.elsewhere);
				this.store.setMessageBody(message.id, body!.trim());
				if (!(user.kind === "human" && user.verified === true))
					this.registry.unverifyMessage(message.id);
				return this.store.receipt(message.id, agent.id);
			}
		}
	}

	private waitsForIdle(agent: Agent, message: Message, r: Receipt): boolean {
		if (
			agent.status !== "busy" ||
			r.via === "codex-queue-start" ||
			r.via === "codex-queue-consumed"
		)
			return false;
		const queuedTurn =
			r.via === "codex-queue" ||
			(r.via === "extension" && agent.meta.acp === "1");
		if (
			(message.priority === "urgent" || r.detail === URGENT_HANDOFF) &&
			!queuedTurn
		)
			return false;
		const since = this.busySince.get(agent.id) ?? this.started;
		return r.updatedAt >= since;
	}

	private editable(message: Message): boolean {
		for (const r of this.store.receiptsFor(message.id)) {
			if (this.router.activeHandoff(r.agentId, message.id)) return false;
			if (r.state === "withdrawn") continue;
			const parts = splitAddress(r.agentId);
			if (parts) {
				if (!this.inOutbox(parts.machineId, message.id, parts.localId))
					return false;
			} else if (!WAITING.has(r.state)) return false;
		}
		return true;
	}

	private inOutbox(machineId: string, messageId: string, localId: string) {
		if (this.store.outboxIsSending(machineId, messageId)) return false;
		return this.store
			.outboxFor(machineId)
			.some((e) => e.messageId === messageId && e.targetIds.includes(localId));
	}

	private message(messageId: string): Message {
		const m = this.store.getMessage(messageId);
		if (!m) fail("not_found", `no message ${messageId}`);
		return m;
	}

	/** The active turn takes it at its next hook, or the relay sends it. */
	private sendingNow(agent: Agent, receipt: Receipt): boolean {
		return (
			receipt.state === "queued" &&
			receipt.via === NATIVE_STEER &&
			agent.status === "busy" &&
			!this.registry.betweenTurns(agent)
		);
	}

	private canPromote(agent: Agent): boolean {
		return (
			agent.status !== "gone" &&
			(this.router.canPush(agent) ||
				(agent.status === "busy" &&
					!this.registry.betweenTurns(agent) &&
					this.registry.hasNativeHook(agent)))
		);
	}

	private whyNoPromote(agent: Agent): string {
		if (agent.status === "gone") return WHY.gone;
		return this.registry.hasNativeHook(agent) ? WHY.noWake : WHY.noPush;
	}

	private item(
		agentId: string,
		message: Message,
		receipt: Receipt,
		mine: boolean,
		o: {
			state: QueueState;
			where: QueueItem["where"];
			dueAt: number | null;
			withdraw?: string;
			promote?: string;
			edit?: string;
		},
	): QueueItem {
		return {
			messageId: message.id,
			agentId,
			from: { id: message.fromId, name: mine ? "You" : message.fromName },
			mine,
			body: message.body,
			priority:
				receipt.via === NATIVE_STEER || receipt.detail === URGENT_HANDOFF
					? "urgent"
					: message.priority,
			createdAt: message.createdAt,
			state: o.state,
			detail: receipt.detail
				? sentence(receipt.detail)
				: (WAITS[o.state] ?? null),
			attempt: receipt.attempt ?? 1,
			dueAt: o.dueAt,
			where: o.where,
			canWithdraw: !o.withdraw,
			canPromote: !o.promote,
			canEdit: !o.edit,
			why: defined({
				withdraw: o.withdraw,
				promote: o.promote,
				edit: o.edit,
			}),
		};
	}

	private audit(
		user: Principal,
		op: string,
		target: string,
		messageId: string,
	) {
		this.store.audit({
			at: Date.now(),
			principal: principalLabel(user),
			op,
			target,
			detail: JSON.stringify({ messageId }),
			ok: true,
		});
	}
}

/** The `partial` fields of a queue list when the agent's machine is silent. */
export function machineSilent(
	machine?: string | null,
): Required<Pick<QueueList, "partial" | "partialCode">> {
	return {
		partial: `Messages that wait on ${machine ?? "the agent's machine"} could not be loaded. The machine did not answer.`,
		partialCode: "machine_silent",
	};
}

export function isMine(p: Principal, m: Pick<Message, "fromId">): boolean {
	if (p.kind !== "human") return false;
	const id = `user:${p.login}`;
	return m.fromId === id || m.fromId.endsWith(`/${id}`);
}

function sortItems(items: QueueItem[]): QueueItem[] {
	return items.sort((a, b) => a.createdAt - b.createdAt);
}

function messageIdOf(params: unknown): string {
	const id = (params as { messageId?: unknown } | null)?.messageId;
	if (typeof id !== "string" || !id)
		fail("bad_request", "`messageId` is required");
	return id;
}

function checkBody(body: unknown): asserts body is string {
	if (typeof body !== "string" || !body.trim())
		refuse("bad_request", "The message is empty.");
	if (body.trim().length > LIMITS.maxBody)
		refuse(
			"too_large",
			`The message is longer than ${LIMITS.maxBody} characters.`,
		);
}

function operatorName(p: Principal): string {
	return p.kind === "human" ? (p.name ?? p.login) : "the operator";
}
