import { randomUUID } from "node:crypto";
import { pushFor } from "../harnesses/index.ts";
import { neutralizeHumanTag } from "../human-tag.ts";
import { daemonLog } from "../log.ts";
import { fail } from "../rpc.ts";
import type { QueuedDeliveryAction, Store } from "../store.ts";
import type { Agent, Message, Receipt } from "../types.ts";
import { type UploadedImage, usesInlineImagePrompt } from "../upload-images.ts";
import type { Caller } from "./caller.ts";
import { LIMITS } from "./limits.ts";
import { OutgoingPreviews } from "./outgoing-previews.ts";
import { isLocalSubagentId, isRemote } from "./pool.ts";
import type { Registry } from "./registry.ts";
import { conversationScope, inConversation } from "./session-history.ts";
import type { Sessions } from "./sessions.ts";
import { formatPush, type PushMessage, writeReceipt } from "./util.ts";
import type { Waiters } from "./waiters.ts";

export const URGENT_HANDOFF = "sent with urgent priority";
export const NATIVE_STEER = "pulsar-native-steer";
export const NEXT_TURN = "pulsar-next-turn";
export const NATIVE_AWAIT_PROMPT = "pulsar-native-await-prompt";

const HOOK_BATCH = 8;
const CONTINUATION_TTL_MS = 60_000;
const HOOK_GRACE_MS = 10_000;
type Continuation = {
	pid: number | null;
	birth: string;
	execution: number;
	expires: number;
	ids: Set<string>;
};

export class Router {
	private readonly store: Store;
	private readonly previews: OutgoingPreviews;
	private readonly registry: Registry;
	private readonly sessions: Sessions;
	private readonly waiters: Waiters;
	private readonly resolveSubagent: (id: string) => Promise<Agent | undefined>;
	onHandoff: (message: Message, agent: Agent, receipt: Receipt) => void =
		() => {};
	onTerminalReceipt: (receipt: Receipt) => void = () => {};

	private readonly reportedExtensionStatus = new WeakMap<
		Caller,
		{ agentId: string; status: "busy" | "idle" }
	>();
	private readonly releasingNextTurn = new Set<string>();
	private readonly nativeContinuations = new Map<string, Continuation>();
	private readonly hookSubmissions = new Map<string, number>();
	private readonly wakeHinted = new Map<string, number>();
	private readonly pushing = new Map<string, Promise<Receipt>>();
	private readonly hookGrace = new Map<string, ReturnType<typeof setTimeout>>();
	hookGraceMs = HOOK_GRACE_MS;
	private readonly waking = new Map<string, Promise<Receipt>>();
	private readonly wakeRequests = new Map<
		string,
		{
			caller: Caller;
			finish: (ok: boolean | null, busy?: boolean) => void;
			started?: () => void;
		}
	>();

	wakeResult(caller: Caller, params: Record<string, unknown>) {
		const request = this.wakeRequests.get(String(params.requestId));
		if (!request || request.caller !== caller) return { ok: false };
		if (params.started === true && request.started) {
			request.started();
			return { ok: true };
		}
		request.finish(
			params.ok === true ? true : params.uncertain === false ? false : null,
			params.busy === true,
		);
		return { ok: true };
	}

	private wake(
		caller: Caller,
		target: Agent,
		message: PushMessage,
		text: string,
		images?: UploadedImage[],
	) {
		const key = JSON.stringify([target.id, message.id]);
		const via =
			target.meta.acpChildPrompt === "1" ? "acp-child" : "native-wake";
		const pending = this.waking.get(key);
		if (pending) return pending;
		const requestId = randomUUID();
		const result = new Promise<Receipt>((resolve) => {
			const finish = (ok: boolean | null, busy = false) => {
				clearTimeout(timeout);
				caller.closed.removeEventListener("abort", cancel);
				this.wakeRequests.delete(requestId);
				if (via === "acp-child" && sent) {
					const cur = this.store.receipt(message.id, target.id);
					if (
						cur &&
						(cur.state !== "sent" ||
							(cur.attempt ?? 1) !== (message.attempt ?? 1))
					)
						return resolve(cur);
				}
				if (ok === null)
					return resolve(
						this.receipt(
							message.id,
							target,
							"unknown",
							via,
							"Delivery unknown: the session did not confirm the message.",
						),
					);
				const v = ok
					? via
					: busy && via === "acp-child"
						? NEXT_TURN
						: via === "native-wake" &&
								message.priority === "urgent" &&
								this.registry.hasNativeHook(target)
							? NATIVE_STEER
							: via;
				const detail = ok
					? message.priority === "urgent"
						? URGENT_HANDOFF
						: null
					: "The conversation could not take the message.";
				resolve(
					this.receipt(
						message.id,
						target,
						ok ? "delivered" : "queued",
						v,
						detail,
					),
				);
			};
			const cancel = () => finish(null);
			const timeout = setTimeout(cancel, 15_000);
			let sent: Receipt | undefined;
			const started =
				via === "acp-child"
					? () => {
							clearTimeout(timeout);
							if (sent) resolve(sent);
						}
					: undefined;
			this.wakeRequests.set(requestId, { caller, finish, started });
			caller.closed.addEventListener("abort", cancel, { once: true });
			if (caller.closed.aborted) finish(false);
			else {
				sent = this.receipt(
					message.id,
					target,
					"sent",
					via,
					"Submitted to the session",
				);
				caller.emit("wake", {
					requestId,
					messageId: message.id,
					attempt: message.attempt ?? 1,
					sessionId: target.sessionId,
					...(via === "acp-child" &&
						message.priority === "urgent" && { urgent: true }),
					text,
					...(images?.length && { images }),
				});
			}
		}).finally(() => this.waking.delete(key));
		this.waking.set(key, result);
		return result;
	}

	constructor(deps: {
		store: Store;
		registry: Registry;
		sessions: Sessions;
		waiters: Waiters;
		resolveSubagent?: (id: string) => Promise<Agent | undefined>;
	}) {
		this.store = deps.store;
		this.previews = new OutgoingPreviews(deps.store);
		this.registry = deps.registry;
		this.sessions = deps.sessions;
		this.waiters = deps.waiters;
		this.resolveSubagent = deps.resolveSubagent ?? (async () => undefined);
		this.registry.onBetweenTurns = (agent) => void this.releaseNextTurn(agent);
	}

	private receipt(
		messageId: string,
		agent: Agent,
		state: Receipt["state"],
		via: string | null,
		detail: string | null,
		queuedAction: QueuedDeliveryAction = "wait",
	) {
		const receipt = writeReceipt(
			this.store,
			messageId,
			agent,
			state,
			via,
			detail,
			queuedAction,
		);
		if (
			receipt.state === "unknown" ||
			receipt.state === "refused" ||
			receipt.state === "failed"
		)
			this.onTerminalReceipt(receipt);
		return receipt;
	}

	async deliver(
		message: Message,
		sender: Agent,
		target: Agent,
	): Promise<Receipt> {
		const current = isLocalSubagentId(target.id)
			? await this.resolveSubagent(target.id)
			: target;
		if (!current) return this.unavailableSubagent(message.id, target);
		if (
			!current.id.includes(":pid:") &&
			message.body.includes("Attached: ") &&
			this.registry.userFraming(sender)
		) {
			const login = (sender.meta.localId ?? sender.id).slice("user:".length);
			await this.previews
				.remember(current.id, login, message)
				.catch(() =>
					daemonLog("Could not preserve an outgoing attachment preview"),
				);
		}
		const r = await this.route(message, sender, current);
		return this.handedOff(message, current, r);
	}

	private unavailableSubagent(messageId: string, target: Agent) {
		return this.receipt(
			messageId,
			target,
			"refused",
			null,
			"subagent is no longer available for direct messages",
		);
	}

	private isReplyToTarget(target: Agent, message: Message): boolean {
		if (!message.replyTo) return false;
		const seen = new Set<string>();
		let curId: string | null = message.replyTo;
		for (let depth = 0; depth < 50 && curId; depth++) {
			if (seen.has(curId)) break;
			seen.add(curId);
			const orig = this.store.getMessage(curId);
			if (orig) {
				if (orig.fromId === target.id) return true;
				curId = orig.replyTo;
				continue;
			}
			const rm = this.store.getRoomMessage(curId);
			if (rm) {
				if (rm.fromId === target.id) return true;
				curId = rm.replyTo;
				continue;
			}
			break;
		}
		return false;
	}

	/** What the recipient's inbound policy does with this message, if it stops it. */
	inboundBlock(
		message: Message,
		target: Agent,
	): { state: "refused" | "held"; detail: string } | null {
		if (target.inbound === "refuse")
			return { state: "refused", detail: "recipient refuses messages" };
		if (target.inbound === "hold")
			return { state: "held", detail: "recipient holds messages" };
		if (target.inbound === "replies" && !this.isReplyToTarget(target, message))
			return {
				state: "held",
				detail:
					"recipient only accepts replies to messages it sent (inbound=replies); pass replyTo referencing one of its messages",
			};
		return null;
	}

	private async route(
		message: Message,
		sender: Agent,
		target: Agent,
	): Promise<Receipt> {
		if (this.store.deliveryRevoked(message.id, target.id))
			return this.store.receipt(message.id, target.id)!;
		this.registry.noteMessageFraming(message.id, sender);
		if (isRemote(target))
			fail("internal", `${target.id} is not on this machine`);
		const blocked = this.inboundBlock(message, target);
		if (blocked)
			return this.receipt(
				message.id,
				target,
				blocked.state,
				null,
				blocked.detail,
			);
		if (
			this.store.unreadCount(target.id, conversationScope(target)) >=
			LIMITS.inboxCap
		)
			return this.refused(
				message.id,
				target,
				`recipient inbox is full (${LIMITS.inboxCap} unread)`,
			);
		this.receipt(message.id, target, "queued", null, null);
		const msg = this.registry.deliveredTo(message, target, sender);

		if (this.waiters.takeReply(target.id, msg, conversationScope(target))) {
			this.store.markRead(target.id, [message.id], Date.now());
			return this.receipt(message.id, target, "read", "ask", null);
		}

		const live =
			message.priority !== "fyi" && target.reach === "push"
				? { ...msg, pushed: true }
				: msg;
		for (const c of this.sessions.forAgent(target.id)) c.emit("message", live);
		if (this.waiters.takeMessage(target.id, msg, conversationScope(target))) {
			this.store.markRead(target.id, [message.id], Date.now());
			return this.receipt(message.id, target, "read", "wait", null);
		}
		if (message.priority === "fyi")
			return this.queued(message.id, target, "fyi: waits in the inbox");
		return this.pushCurrent(message, sender, target);
	}

	private handedOff(message: Message, target: Agent, r: Receipt): Receipt {
		if (message.tracked) this.onHandoff(message, target, r);
		return r;
	}

	deliverRemote(message: Message, sender: Agent, targets: Agent[]): Receipt[] {
		if (targets.length === 0) return [];
		const pool = this.registry.pool;
		if (!pool) fail("unsupported", "this daemon has no pool links");
		const byMachine = new Map<string, Agent[]>();
		for (const t of targets) {
			const id = t.meta.machineId!;
			const list = byMachine.get(id);
			if (list) list.push(t);
			else byMachine.set(id, [t]);
		}
		const fromUser = this.registry.userFraming(sender) !== null;
		const receipts: Receipt[] = [];
		for (const [machineId, list] of byMachine) {
			const r = pool.enqueue(machineId, message, sender, fromUser, list);
			for (const t of list)
				receipts.push(this.receipt(message.id, t, r.state, r.via, r.detail));
		}
		return receipts;
	}

	async push(
		message: PushMessage,
		sender: Agent,
		target: Agent,
	): Promise<Receipt> {
		const current = isLocalSubagentId(target.id)
			? await this.resolveSubagent(target.id)
			: target;
		const receipt = this.store.receipt(message.id, target.id);
		if (receipt && receipt.state !== "queued" && receipt.state !== "held")
			return receipt;
		return current
			? this.pushCurrent(message, sender, current)
			: this.unavailableSubagent(message.id, target);
	}

	activeHandoff(agentId: string, messageId: string) {
		return this.pushing.has(JSON.stringify([agentId, messageId]));
	}

	private queued(
		messageId: string,
		target: Agent,
		detail: string,
		via: string | null = null,
	) {
		return this.receipt(messageId, target, "queued", via, detail);
	}

	private refused(messageId: string, target: Agent, detail: string) {
		return this.receipt(messageId, target, "refused", null, detail);
	}

	private async pushCurrent(
		message: PushMessage,
		sender: Agent,
		target: Agent,
		viaRelay = false,
	): Promise<Receipt> {
		const key = JSON.stringify([target.id, message.id]);
		const pending = this.pushing.get(key);
		if (pending) return pending;
		if (
			target.meta.acpChildPrompt === "1" &&
			target.status === "busy" &&
			(message.priority !== "urgent" || !this.registry.canSteer(target))
		)
			return this.queued(
				message.id,
				target,
				"Waiting for the child’s current turn to finish",
				NEXT_TURN,
			);
		if (
			message.priority === "normal" &&
			(!isLocalSubagentId(target.id) || this.registry.hasNativeHook(target)) &&
			this.registry.canSteer(target) &&
			(this.turnActive(target) || !this.extensionReadyForTurn(target))
		) {
			return this.queued(
				message.id,
				target,
				target.harness === "antigravity" &&
					target.status === "idle" &&
					!this.canPush(target)
					? "Waiting for the next prompt in Antigravity"
					: "Waiting for the current turn to finish",
				NEXT_TURN,
			);
		}
		const handoff = Promise.resolve().then(() =>
			this.handoff(message, sender, target, viaRelay),
		);
		this.pushing.set(key, handoff);
		try {
			return await handoff;
		} finally {
			this.pushing.delete(key);
		}
	}

	private turnActive(agent: Agent): boolean {
		return agent.status === "busy" && !this.registry.betweenTurns(agent);
	}

	/** A hook runs only at a model call. If none runs soon, use the relay. */
	private relayAfterGrace(messageId: string, agentId: string) {
		const key = JSON.stringify([agentId, messageId]);
		clearTimeout(this.hookGrace.get(key));
		const timer = setTimeout(() => {
			this.hookGrace.delete(key);
			this.relayMissedHook(messageId, agentId).catch((error) => {
				if (!this.registry.closed)
					daemonLog(`urgent relay fallback failed: ${error}`);
			});
		}, this.hookGraceMs);
		timer.unref?.();
		this.hookGrace.set(key, timer);
	}

	private async relayMissedHook(messageId: string, agentId: string) {
		if (this.registry.closed) return;
		const agent = isLocalSubagentId(agentId)
			? this.registry.discoveredSubagent(agentId)
			: this.registry.get(agentId);
		const receipt = this.store.receipt(messageId, agentId);
		const message = this.store.getMessage(messageId);
		if (
			!agent ||
			!message ||
			agent.status === "gone" ||
			(agent.inbound !== "accept" && agent.inbound !== "replies") ||
			receipt?.state !== "queued" ||
			receipt.via !== NATIVE_STEER ||
			this.activeHandoff(agentId, messageId) ||
			!this.registry.wakeRelay(agent)
		)
			return;
		const result = await this.pushCurrent(
			{ ...message, attempt: receipt.attempt ?? 1, priority: "urgent" },
			this.registry.senderOf(message),
			agent,
			true,
		);
		this.handedOff(message, agent, result);
	}

	private extensionReadyForTurn(agent: Agent): boolean {
		const extension = this.sessions.extensionFor(agent.id);
		if (!extension) return this.canPush(agent);
		if (agent.meta.acp !== "1" && !this.sessions.supports(extension, "steer"))
			return true;
		const report = this.reportedExtensionStatus.get(extension);
		return (
			report?.agentId === agent.id &&
			(report.status === "idle" || this.registry.betweenTurns(agent))
		);
	}

	reportStatus(caller: Caller, agent: Agent, status: "busy" | "idle") {
		if (caller !== this.sessions.extensionFor(agent.id)) return;
		this.reportedExtensionStatus.set(caller, { agentId: agent.id, status });
		if (status === "idle") void this.releaseNextTurn(agent);
	}

	async releaseNextTurn(agent: Agent) {
		const agentId = agent.id;
		if (this.releasingNextTurn.has(agentId)) return;
		this.releasingNextTurn.add(agentId);
		try {
			if (this.registry.closed) return;
			for (const queued of this.store.unread(
				agentId,
				LIMITS.inboxCap,
				undefined,
				conversationScope(agent),
			)) {
				const current = isLocalSubagentId(agentId)
					? this.registry.discoveredSubagent(agentId)
					: this.registry.get(agentId);
				if (
					this.registry.closed ||
					!current ||
					!this.extensionReadyForTurn(current) ||
					(current.inbound !== "accept" && current.inbound !== "replies") ||
					current.status === "gone" ||
					this.turnActive(current)
				)
					break;
				const receipt = this.store.receipt(queued.id, agentId);
				if (
					receipt?.state !== "queued" ||
					(receipt.via !== NEXT_TURN && receipt.via !== NATIVE_STEER) ||
					this.activeHandoff(agentId, queued.id)
				)
					continue;
				const message = this.store.getMessage(queued.id);
				if (!message) continue;
				const attempt = receipt.attempt ?? 1;
				const push = {
					...message,
					attempt,
					...(receipt.via === NATIVE_STEER && { priority: "urgent" as const }),
				};
				const result = await this.pushCurrent(
					push,
					this.registry.senderOf(message),
					current,
				);
				this.handedOff(message, current, result);
				if (current.meta.acp === "1" && result.state === "sent") break;
			}
		} catch (error) {
			if (!this.registry.closed)
				daemonLog(`next-turn delivery failed: ${error}`);
		} finally {
			this.releasingNextTurn.delete(agentId);
		}
	}

	private frame(
		message: PushMessage,
		sender: Agent,
		target: Agent,
		name = sender.name,
	) {
		const view = this.registry.messageFor(message, target, sender);
		if (view.fromId !== message.fromId)
			return formatPush(view, {
				name: view.fromName,
				harness: "unknown",
				project: null,
				machine: undefined,
			});
		const framing = this.registry.messageFraming(message.id, sender);
		return formatPush(
			message,
			{ ...sender, name },
			framing === "verified"
				? { kind: "human", name: this.registry.operatorNameOf(sender) }
				: framing === "unverified"
					? { kind: "unverified" }
					: { kind: "agent" },
		);
	}

	canSkipNativeHook(agentId: string, startsTurn: boolean) {
		return (
			!(startsTurn && this.nativeContinuations.has(agentId)) &&
			!this.store.unreadCount(agentId)
		);
	}

	planNativeContinuation(target: Agent, birth: string, execution: number) {
		if (
			(target.inbound !== "accept" && target.inbound !== "replies") ||
			this.sessions.extensionFor(target.id) ||
			this.registry.wakeRelay(target) ||
			pushFor(target) ||
			this.releasingNextTurn.has(target.id) ||
			this.hookSubmissions.has(target.id)
		)
			return false;
		const prior = this.nativeContinuations.get(target.id);
		if (
			prior?.pid === target.pid &&
			prior.birth === birth &&
			execution <= prior.execution
		)
			return false;
		for (const key of this.pushing.keys()) {
			if (JSON.parse(key)[0] === target.id) return false;
		}
		const unread = this.store.unread(target.id, LIMITS.inboxCap);
		const ids = new Set(
			unread
				.filter(
					(m) =>
						m.priority === "normal" && this.nativeNextTurn(target.id, m.id),
				)
				.slice(0, HOOK_BATCH)
				.map((m) => m.id),
		);
		if (!ids.size) return false;
		this.nativeContinuations.delete(target.id);
		this.nativeContinuations.set(target.id, {
			pid: target.pid,
			birth,
			execution,
			ids,
			expires: Date.now() + CONTINUATION_TTL_MS,
		});
		if (this.nativeContinuations.size > 256)
			this.nativeContinuations.delete(
				this.nativeContinuations.keys().next().value!,
			);
		return true;
	}

	retainNativeNextTurn(target: Agent) {
		this.nativeContinuations.delete(target.id);
		for (const message of this.store.unread(target.id, LIMITS.inboxCap)) {
			if (
				message.priority !== "normal" ||
				!this.nativeNextTurn(target.id, message.id) ||
				this.activeHandoff(target.id, message.id)
			)
				continue;
			this.receipt(
				message.id,
				target,
				"queued",
				NATIVE_AWAIT_PROMPT,
				"Waiting for a new user prompt because the previous native turn did not finish normally",
			);
		}
	}

	private nativeNextTurn(target: string, message: string) {
		const receipt = this.store.receipt(message, target);
		return receipt?.state === "queued" && receipt.via === NEXT_TURN;
	}

	takeForHook(
		caller: Caller,
		target: Agent,
		first: boolean,
		pre?: { birth: string; invocation: number },
	): Array<{ id: string; text: string }> {
		if (
			(target.inbound !== "accept" && target.inbound !== "replies") ||
			caller.closed.aborted
		)
			return [];
		const reservation = this.nativeContinuations.get(target.id);
		let ready: Set<string> | undefined;
		if (pre && reservation) {
			if (pre.invocation === 0) this.nativeContinuations.delete(target.id);
			else if (
				reservation.pid === target.pid &&
				reservation.birth === pre.birth
			) {
				if (reservation.expires >= Date.now()) ready = new Set(reservation.ids);
				reservation.ids.clear();
			}
		}
		const messages: Array<{ id: string; text: string; attempt: number }> = [];
		for (const m of this.store.unread(target.id, LIMITS.inboxCap)) {
			const pending = this.store.receipt(m.id, target.id);
			const priority = pending?.via === NATIVE_STEER ? "urgent" : m.priority;
			if (
				priority === "fyi" ||
				(priority === "normal" &&
					!first &&
					(!ready?.has(m.id) || !this.nativeNextTurn(target.id, m.id))) ||
				this.activeHandoff(target.id, m.id)
			)
				continue;
			const sender = this.registry.senderOf(m);
			const attempt = pending?.attempt ?? 1;
			const text = this.frame(
				{ ...m, priority, attempt },
				sender,
				target,
				m.fromName,
			);
			const receipt = this.receipt(
				m.id,
				target,
				"sent",
				"native-hook",
				"Submitted to the session hook",
			);
			this.handedOff(m, target, receipt);
			messages.push({ id: m.id, text, attempt });
			if (messages.length === HOOK_BATCH) break;
		}
		if (
			target.harness === "antigravity" &&
			target.meta.acp !== "1" &&
			!target.meta.subagentOf
		) {
			if (this.registry.wakeRelay(target) || pushFor(target))
				this.wakeHinted.delete(target.id);
			else if (
				messages.length &&
				this.wakeHinted.get(target.id) !== (target.pid ?? 0)
			) {
				this.wakeHinted.set(target.id, target.pid ?? 0);
				if (this.wakeHinted.size > 256)
					this.wakeHinted.delete(this.wakeHinted.keys().next().value!);
				messages[0]!.text +=
					"\n\n[Pulsar note: Antigravity wake is not active for this process, so this message waited for your next turn. Run `pulsar wake` outside the sandbox so future messages wake this session automatically.]";
			}
		}
		if (messages.length) {
			this.hookSubmissions.set(
				target.id,
				(this.hookSubmissions.get(target.id) ?? 0) + 1,
			);
			caller.closed.addEventListener(
				"abort",
				() => {
					const pending = this.hookSubmissions.get(target.id) ?? 0;
					if (pending <= 1) this.hookSubmissions.delete(target.id);
					else this.hookSubmissions.set(target.id, pending - 1);
					for (const m of messages) {
						const current = this.store.receipt(m.id, target.id);
						if (
							current?.state !== "sent" ||
							current.via !== "native-hook" ||
							current.attempt !== m.attempt
						)
							continue;
						this.receipt(
							m.id,
							target,
							"unknown",
							"native-hook",
							"Delivery unknown: the native hook closed before it confirmed submission.",
						);
					}
				},
				{ once: true },
			);
		}
		return messages;
	}

	private async handoff(
		message: PushMessage,
		sender: Agent,
		target: Agent,
		viaRelay = false,
	): Promise<Receipt> {
		if (this.store.deliveryRevoked(message.id, target.id))
			return this.store.receipt(message.id, target.id)!;
		const resumeKey =
			conversationScope(target) === undefined
				? undefined
				: this.store.receiptResumeKey(message.id, target.id);
		if (!inConversation(target, resumeKey)) {
			const queued = this.store.receipt(message.id, target.id);
			if (queued) return queued;
		}
		const text = this.frame(message, sender, target);
		const detail = message.priority === "urgent" ? URGENT_HANDOFF : null;
		const ext = this.sessions.extensionFor(target.id);
		const refs = message.imageRefs;
		const images =
			refs?.length && usesInlineImagePrompt(target.meta, !!ext)
				? this.store.uploadedImages(
						refs,
						sender.harness === "user"
							? (sender.meta.localId ?? sender.id).slice("user:".length)
							: "",
						target.id,
					)
				: [];
		if (!images)
			return this.receipt(
				message.id,
				target,
				"failed",
				"extension",
				"An uploaded image expired or belongs to a different session. Attach it again.",
			);
		if (ext) {
			ext.emit("push", {
				...(resumeKey && { resumeKey }),
				...(images.length && { images }),
				message: {
					...this.registry.deliveredTo(message, target, sender),
					...attemptOf(message),
				},
				text,
			});
			return this.receipt(message.id, target, "sent", "extension", detail);
		}
		const relay = this.registry.wakeRelay(target);
		const adapter = pushFor(target);
		const q = (d: string, via?: string) =>
			this.queued(message.id, target, d, via);
		if (
			message.priority === "urgent" &&
			this.registry.hasNativeHook(target) &&
			!(viaRelay && relay) &&
			(this.turnActive(target) || (!relay && !adapter))
		) {
			if (relay) this.relayAfterGrace(message.id, target.id);
			return q("Waiting for the session’s next message hook", NATIVE_STEER);
		}
		if (relay) return this.wake(relay, target, message, text, images);
		if (
			target.meta.subagentPull === "1" ||
			target.meta.subagentPull === "native-hook"
		)
			return q("waiting for this subagent's next supported hook");
		if (target.meta.subagentPull === "inbox")
			return q("waiting in this subagent's own inbox");
		if (isLocalSubagentId(target.id) && target.meta.subagentNative !== "1")
			return this.refused(
				message.id,
				target,
				"subagent is no longer connected",
			);
		if (!adapter) return q("no push path: waits in the inbox");
		const r = await adapter.deliver(
			target,
			text,
			message.priority,
			neutralizeHumanTag(sender.name),
			(id) => this.store.reserveProviderDelivery(message.id, target.id, id),
		);
		if (r.uncertain)
			return this.receipt(
				message.id,
				target,
				"unknown",
				r.via,
				`Delivery unknown: ${r.detail ?? "the session did not confirm the handoff."}`,
			);
		if (r.ok)
			return this.receipt(
				message.id,
				target,
				r.confirmed ? "delivered" : "sent",
				r.via,
				r.detail ?? detail,
			);
		const retry = (message.attempt ?? 1) > 1;
		return this.receipt(
			message.id,
			target,
			"queued",
			r.via,
			`push failed, ${retry ? "will retry" : "waits in the inbox"}: ${r.detail ?? "unknown"}`,
			retry ? "retry" : "wait",
		);
	}

	canPush(target: Agent): boolean {
		return this.registry.reachOf(target) === "push";
	}

	private acceptingRecipient(
		agentId: string,
		scope: ReturnType<typeof conversationScope>,
	) {
		const current = isLocalSubagentId(agentId)
			? this.registry.discoveredSubagent(agentId)
			: this.registry.get(agentId);
		return current &&
			current.status !== "gone" &&
			(current.inbound === "accept" || current.inbound === "replies") &&
			conversationScope(current) === scope
			? current
			: undefined;
	}

	async flushQueued(agent: Agent, maxAttempts?: number, beforeMs?: number) {
		const scope = conversationScope(agent);
		for (const queued of this.store.unread(
			agent.id,
			LIMITS.inboxCap,
			undefined,
			scope,
		)) {
			if (this.registry.closed) break;
			const current = this.acceptingRecipient(agent.id, scope);
			if (!current || !this.canPush(current)) break;
			const msg = this.store.getMessage(queued.id);
			if (!msg) continue;
			const receipt = this.store.receipt(msg.id, agent.id);
			if (
				msg.priority === "fyi" ||
				receipt?.state !== "queued" ||
				receipt.via === NEXT_TURN ||
				receipt.via === NATIVE_AWAIT_PROMPT ||
				receipt.via === NATIVE_STEER ||
				(beforeMs !== undefined && receipt.updatedAt > beforeMs)
			)
				continue;
			const sender = this.registry.senderOf(msg);
			const attempt = receipt.attempt ?? 1;
			const push: PushMessage =
				attempt > 1 && maxAttempts ? { ...msg, attempt, maxAttempts } : msg;
			this.handedOff(msg, current, await this.push(push, sender, current));
		}
		if (!this.registry.closed) await this.releaseNextTurn(agent);
	}

	async releaseHeld(agent: Agent, maxAttempts?: number) {
		const scope = conversationScope(agent);
		for (const msg of this.store.held(agent.id, scope)) {
			if (this.registry.closed) break;
			const current = this.acceptingRecipient(agent.id, scope);
			if (!current) break;
			if (current.inbound === "replies" && !this.isReplyToTarget(current, msg))
				continue;
			const held = this.store.receipt(msg.id, current.id);
			if (held?.state !== "held") continue;
			const attempt = held.attempt ?? 1;
			const push: PushMessage =
				attempt > 1 && maxAttempts ? { ...msg, attempt, maxAttempts } : msg;
			const sender = this.registry.senderOf(msg);
			const queued = this.receipt(msg.id, current, "queued", null, null);
			this.handedOff(
				msg,
				current,
				msg.priority !== "fyi"
					? await this.push(push, sender, current)
					: queued,
			);
		}
	}
}

function attemptOf(m: PushMessage) {
	return m.attempt && m.attempt > 1
		? { attempt: m.attempt, maxAttempts: m.maxAttempts }
		: {};
}
