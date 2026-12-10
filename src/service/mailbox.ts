import {
	agentAddr,
	operatorAddr,
	parseAddress,
	parseWaitTarget,
} from "../address.ts";
import type { HitlPayload, RoomKind } from "../http/wire.ts";
import { neutralizeHumanTag } from "../human-tag.ts";
import { RpcError } from "../rpc.ts";
import { isBroadcast, matches, parseSelector } from "../selector.ts";
import type { Store } from "../store.ts";
import type { Agent, Message, Priority, Receipt } from "../types.ts";
import { CLOSED_REQUEST_STATES } from "../types.ts";
import { type Caller, OPERATOR_ID } from "./caller.ts";
import { terminalReplyEvent, trackLevel } from "./delivery.ts";
import type { EventBus } from "./events.ts";
import { INTERVALS, LIMITS } from "./limits.ts";
import {
	isLocalSubagentId,
	isRemote,
	splitAddress,
	splitSubagentId,
} from "./pool.ts";
import { type Registry, USER_PREFIX } from "./registry.ts";
import type { RoomService } from "./rooms.ts";
import type { Router } from "./router.ts";
import { conversationScope, inConversation } from "./session-history.ts";
import {
	clampInt,
	delivered,
	newId,
	normalPriority,
	toPublic,
	writeOfflineReceipt,
	writeReceipt,
} from "./util.ts";
import type { Waiters, WaitKind } from "./waiters.ts";

export interface SendInput {
	imageRefs?: string[];
	payload?: HitlPayload;
	to: string;
	body: string;
	priority: Priority;
	replyTo: string | null;
	expectReply: boolean;
	room?: {
		title?: string;
		goal?: string | null;
		kind?: RoomKind;
		members?: string[];
		pinned?: boolean;
		wake?: boolean;
	};
}

/** Words that name the human operator in a send's `to`, besides their own names. */
const OPERATOR_WORDS = new Set([
	"operator",
	"human",
	"user",
	"human operator",
	"the operator",
	"the user",
	"my operator",
]);

/** A name as `to` aliases compare it: no case, `@` or surrounding quotes. */
function aliasKey(name: string): string {
	return name
		.trim()
		.replace(/^["'@]+|["']+$/g, "")
		.trim()
		.toLowerCase();
}

/** A message id (`m_...`): a history query that is one looks the message up. */
const MESSAGE_ID = /^m_[a-z0-9]+$/;

/** Past this many senders, a send first drops the ones with nothing recent. */
const SEND_LOG_SWEEP = 1000;

/**
 * Messages: send, reply, inbox, history, receipts and waits, with body and
 * rate limits. Delivery itself is the router's.
 */
export class Mailbox {
	private sendLog = new Map<string, number[]>();
	private readonly store: Store;
	private readonly registry: Registry;
	private readonly router: Router;
	private readonly waiters: Waiters;
	private readonly events: EventBus;
	private readonly resolveSubagent: (id: string) => Promise<Agent | undefined>;
	/** Set by the service: tracked messages an inbox read or `wait` handed over. */
	onRead: (agent: Agent, messages: Message[]) => void = () => {};
	/** Set by the service: persistent bus room routing (`room:<slug>`). */
	rooms?: RoomService;
	/** Set by the service: SQLite-backed task lanes (`lane:<slug>`). */
	lanes?: import("./lanes.ts").LanesService;
	/** Set by the service: universal structured HITL requests. */
	hitl?: import("./hitl.ts").HitlService;

	constructor(deps: {
		store: Store;
		registry: Registry;
		router: Router;
		waiters: Waiters;
		events: EventBus;
		resolveSubagent?: (id: string) => Promise<Agent | undefined>;
	}) {
		this.store = deps.store;
		this.registry = deps.registry;
		this.router = deps.router;
		this.waiters = deps.waiters;
		this.events = deps.events;
		this.resolveSubagent = deps.resolveSubagent ?? (async () => undefined);
	}

	/** The trimmed body, or an error when it is empty or too large. */
	private checkBody(raw: string): string {
		const body = raw.trim();
		if (!body) throw new RpcError("bad_request", "`body` is empty");
		if (body.length > LIMITS.maxBody)
			throw new RpcError(
				"too_large",
				`body is over ${LIMITS.maxBody} characters`,
			);
		return body;
	}

	/**
	 * The sender's recent send times; prunes entries outside the window.
	 * Keys with nothing recent are dropped, so senders that left (every agent
	 * id and pid ever seen) don't stay in memory.
	 */
	private sendTimes(senderId: string, broadcast: boolean): number[] {
		const now = Date.now();
		if (this.sendLog.size > SEND_LOG_SWEEP) this.sweepSendLog(now);
		const key = broadcast ? `${senderId}#*` : senderId;
		const log = (this.sendLog.get(key) ?? []).filter(
			(t) => now - t < INTERVALS.rateWindowMs,
		);
		if (log.length) this.sendLog.set(key, log);
		else this.sendLog.delete(key);
		return log;
	}

	private sweepSendLog(now: number) {
		for (const [key, log] of this.sendLog)
			if (!log.some((t) => now - t < INTERVALS.rateWindowMs))
				this.sendLog.delete(key);
	}

	/**
	 * Who a send counts against: the sender, its process (a new session id
	 * from the same process is not a fresh budget), and, for agents, every
	 * agent together (minting identities cannot escape it).
	 */
	private rateKeys(sender: Agent): Array<{ key: string; scale: number }> {
		const keys = [{ key: sender.id, scale: 1 }];
		if (sender.pid) keys.push({ key: `pid:${sender.pid}`, scale: 1 });
		if (sender.id !== OPERATOR_ID && !sender.id.startsWith(USER_PREFIX))
			keys.push({ key: "agents:*", scale: LIMITS.allAgentsFactor });
		return keys;
	}

	/** Throws when the sender is at a per-minute cap. Records nothing. */
	private checkRate(sender: Agent, broadcast: boolean) {
		const cap = broadcast ? LIMITS.broadcastsPerMinute : LIMITS.sendsPerMinute;
		for (const { key, scale } of this.rateKeys(sender))
			if (this.sendTimes(key, broadcast).length >= cap * scale)
				throw new RpcError(
					"rate_limited",
					broadcast
						? `at most ${LIMITS.broadcastsPerMinute} broadcasts a minute`
						: `at most ${LIMITS.sendsPerMinute} messages a minute`,
				);
	}

	/** Counts an accepted send against the sender's per-minute caps. */
	private recordSend(sender: Agent, broadcast: boolean) {
		for (const { key } of this.rateKeys(sender)) {
			const log = this.sendTimes(key, broadcast);
			log.push(Date.now());
			this.sendLog.set(broadcast ? `${key}#*` : key, log);
		}
	}

	/**
	 * Sends to the live agents `input.to` selects, or to `resolved` when the
	 * caller resolved them already (the app's explicit id list, a dry run's
	 * token). `to` is then only the label stored with the message.
	 */
	async send(
		sender: Agent,
		input: SendInput,
		resolved?: Agent[],
		confirmedId?: string,
	): Promise<{ message: Message; receipts: Receipt[] }> {
		if (!input.to.trim())
			throw new RpcError(
				"bad_request",
				"`to` is required: agent:<name-or-id>, operator, or select:<terms>.",
			);
		const body = this.checkBody(input.body);
		if (confirmedId) {
			const prior = this.store.getMessage(confirmedId);
			if (prior) {
				if (
					prior.fromId !== sender.id ||
					prior.to !== input.to ||
					prior.body !== body ||
					prior.priority !== normalPriority(input.priority) ||
					prior.expectReply !== input.expectReply
				)
					throw new RpcError(
						"forbidden",
						"This send was already committed with different content.",
					);
				return {
					message: prior,
					receipts: this.store.receiptsFor(confirmedId),
				};
			}
		}
		const priority = normalPriority(input.priority);
		const validatedPayload =
			input.payload !== undefined
				? this.hitl
					? this.hitl.validatePayload(input.payload)
					: input.payload
				: undefined;
		if (validatedPayload) {
			const addr = parseAddress(input.to);
			if (validatedPayload.kind === "secret" && addr.kind !== "operator") {
				throw new RpcError(
					"bad_request",
					"Secret release requests can only be sent to operator.",
				);
			}
		}
		let broadcast = false;
		let targets: Agent[] = [];
		if (resolved) {
			targets = [
				...new Map(resolved.map((target) => [target.id, target])).values(),
			];
			const rawSel = input.to.startsWith("select:")
				? input.to.slice(7)
				: input.to;
			broadcast = isBroadcast(parseSelector(rawSel));
		} else {
			const addr = parseAddress(input.to);
			if (addr.kind === "operator") {
				if (this.registry.human(sender.id))
					throw new RpcError(
						"no_recipients",
						`no live agent matches "${input.to}".`,
					);
				return await this.toOperator(
					sender,
					validatedPayload ? { ...input, payload: validatedPayload } : input,
					addr.login,
				);
			}
			if (addr.kind === "room") {
				if (!this.rooms) {
					throw new RpcError(
						"bad_request",
						`Shared rooms (${input.to}) are not available yet.`,
					);
				}
				this.checkRate(sender, false);
				this.recordSend(sender, false);
				return await this.rooms.post(sender, addr.slug, {
					body,
					priority,
					replyTo: input.replyTo,
					expectReply: input.expectReply,
					...input.room,
				});
			}
			if (addr.kind === "lane" || addr.kind === "schedule")
				throw new RpcError(
					"bad_request",
					`Use the ${addr.kind} tool for ${addr.kind}: addresses.`,
				);
			if (addr.kind === "agent") {
				targets = this.registry.resolveAgentAddress(addr.target, sender);
				if (targets.length === 0) {
					const address = splitAddress(addr.target);
					const local =
						address?.machineId === this.store.machineId()
							? address.localId
							: addr.target;
					if (local && local !== sender.id) {
						const child = isLocalSubagentId(local)
							? await this.resolveSubagent(local)
							: this.registry.legacySubagentTarget(local);
						if (child && child.id !== sender.id) targets.push(child);
					}
				}
				if (targets.length > 1)
					throw new RpcError(
						"ambiguous",
						`"${input.to}" matches ${targets.length} agents: ${targets
							.slice(0, 5)
							.map((t) => agentAddr(t.id))
							.join(", ")}. Pass an exact agent:<id>.`,
					);
			} else {
				broadcast = isBroadcast(addr.selector);
				targets = this.registry.resolvePool(addr.raw, sender);
				if (!targets.length && addr.selector.kind !== "all") {
					const exact =
						addr.selector.kind === "name"
							? addr.selector.value
							: addr.selector.terms.find(
									(term) => term.key === "id" && !/[*|]/.test(term.value),
								)?.value;
					const address = exact ? splitAddress(exact) : null;
					const local =
						address?.machineId === this.store.machineId()
							? address.localId
							: exact;
					if (local && local !== sender.id) {
						const child = isLocalSubagentId(local)
							? await this.resolveSubagent(local)
							: this.registry.legacySubagentTarget(local);
						if (
							child &&
							child.id !== sender.id &&
							(addr.selector.kind === "name" ||
								matches(this.registry.view(child), {
									...addr.selector,
									terms: addr.selector.terms.map((term) =>
										term.key === "id" && term.value === exact
											? { ...term, value: child.id }
											: term,
									),
								}))
						)
							targets.push(child);
					}
				}
			}
		}
		if (
			!input.replyTo &&
			targets.some((target) => !this.registry.canDiscover(sender, target))
		)
			throw new RpcError("no_recipients", "no eligible recipient");
		if (targets.length === 0) {
			throw new RpcError(
				"no_recipients",
				`no live agent matches "${input.to}". Call list_agents to see who is online.`,
			);
		}
		this.checkRate(sender, broadcast);
		this.recordSend(sender, broadcast);

		const parent = input.replyTo ? this.store.getMessage(input.replyTo) : null;
		if (input.replyTo) {
			if (!parent) throw new RpcError("not_found", "unknown parent message");
			if (!(sender.id.startsWith(USER_PREFIX) && parent.to === "operator")) {
				this.recipient(sender, parent.id);
			}
			if (targets.length !== 1 || targets[0]?.id !== parent.fromId)
				throw new RpcError(
					"forbidden",
					"a reply can only reach its original sender",
				);
		}
		// The same reply again (a redelivered ask answered twice): the first one stands.
		if (parent) {
			const same = this.sameReply(sender, parent.id, body);
			if (same) return same;
		}
		const tracked = trackLevel(input.expectReply, targets.length, broadcast);
		const message: Message = {
			...(input.imageRefs && { imageRefs: input.imageRefs }),
			...(validatedPayload && { payload: validatedPayload }),
			id: confirmedId ?? newId("m"),
			threadId: parent?.threadId ?? newId("t"),
			fromId: sender.id,
			fromName: sender.name,
			to: broadcast ? "select:*" : input.to,
			body,
			priority,
			replyTo: parent?.id ?? null,
			expectReply: input.expectReply,
			createdAt: Date.now(),
			...(tracked ? { tracked } : {}),
		};
		this.store.addAddressedMessage(
			message,
			targets.map((target) => target.id),
		);
		if (parent) this.store.markReplied(sender.id, parent.id, Date.now());
		this.events.emit("message", {
			message,
			recipients: targets.map((t) => t.name),
		});

		const local = targets.filter((t) => !isRemote(t));
		const remote = targets.filter(isRemote);
		const receipts = [
			...(await Promise.all(
				local.map((t) => this.router.deliver(message, sender, t)),
			)),
			...this.router.deliverRemote(message, sender, remote),
		];
		if (parent)
			this.waiters.resolveReplies(
				parent.id,
				this.registry.deliveredTo(message, targets[0]!, sender),
			);
		return this.sentView(message, receipts, sender);
	}

	private sentView(message: Message, receipts: Receipt[], sender: Agent) {
		const view = this.registry.messageFor(message, sender, sender);
		return view.to === message.to
			? { message, receipts }
			: {
					message: view,
					receipts: receipts.map((r) => ({
						...r,
						agentId: view.to,
						agentName: "Personal agent",
						detail: null,
						result: undefined,
					})),
				};
	}

	/**
	 * A send from an agent that matched no live agent. When `to` names the
	 * human operator ("operator", "user", their login or name, the device
	 * they sent from), it goes to them as a reply to their latest message to
	 * this agent: the same path, and the same rules, as `respond ... reply`.
	 * Otherwise the error says how to answer the operator.
	 */
	private async toOperator(
		sender: Agent,
		input: SendInput,
		login?: string,
	): Promise<{ message: Message; receipts: Receipt[] }> {
		const recent = this.store.fromHumansTo(sender.id, 5);
		const want = login ? aliasKey(login) : null;
		const matching = want
			? recent.filter((m) => this.operatorAliases([m]).has(want))
			: recent;
		if (new Set(matching.map((m) => m.fromId)).size > 1)
			throw new RpcError(
				"bad_request",
				"Several operators sent messages. Reply with the original message ID.",
			);
		const latest = matching[0];
		if (input.payload && this.hitl) {
			const checked = this.checkBody(input.body);
			this.checkRate(sender, false);
			this.recordSend(sender, false);
			const op = this.registry.operator();
			const message: Message = {
				id: newId("m"),
				threadId: latest?.threadId ?? newId("t"),
				fromId: sender.id,
				fromName: sender.name,
				to: operatorAddr(),
				body: checked,
				priority: normalPriority(input.priority),
				replyTo: latest?.id ?? null,
				expectReply: true,
				createdAt: Date.now(),
				payload: input.payload,
			};
			this.store.addAddressedMessage(message, [OPERATOR_ID]);
			if (latest) this.store.markReplied(sender.id, latest.id, Date.now());
			const req = this.hitl.createRequest({
				messageId: message.id,
				agentId: sender.id,
				agentName: sender.name,
				body: message.body,
				payload: input.payload,
			});
			this.registry.setNeedsYou(sender.id, {
				reason: "asked",
				detail: req.title ?? message.body.slice(0, 120),
			});
			const r = writeReceipt(
				this.store,
				message.id,
				op,
				"delivered",
				"hitl",
				req.id,
			);
			this.events.emit("message", { message, recipients: ["operator"] });
			return { message, receipts: [r] };
		}
		if (!latest)
			throw new RpcError(
				"no_recipients",
				`No message from ${input.to} has reached you. To answer your human operator, use respond <message id> state=reply text=<answer>, with the id from the "reply: respond m_..." line at the end of their message.`,
			);
		return this.reply(sender, latest.id, input.body, input.priority);
	}

	/** Every way an agent may name the operator who sent `messages`, as `aliasKey`s. */
	private operatorAliases(messages: Message[]): Set<string> {
		const names = new Set(OPERATOR_WORDS);
		for (const m of messages) {
			const login = m.fromId.slice(
				m.fromId.indexOf(USER_PREFIX) + USER_PREFIX.length,
			);
			const human = this.registry.from(m.fromId, m.fromName);
			for (const n of [
				m.fromName,
				login,
				login.split("@")[0],
				human?.machine,
				human?.meta.operatorName,
			])
				if (n) names.add(aliasKey(n));
		}
		names.delete("");
		return names;
	}

	/** An earlier reply from `sender` to `parentId` with this exact body, with its receipts. */
	private sameReply(
		sender: Agent,
		parentId: string,
		body: string,
	): { message: Message; receipts: Receipt[] } | null {
		const earlier = this.store
			.repliesTo(parentId)
			.find((m) => m.fromId === sender.id);
		if (earlier && earlier.body !== body)
			throw new RpcError(
				"conflict",
				"this recipient already answered the message",
			);
		if (!earlier) {
			const state = this.store.receipt(parentId, sender.id)?.state;
			if (state && CLOSED_REQUEST_STATES.has(state))
				throw new RpcError("conflict", "this request is closed");
		}
		return earlier
			? this.sentView(earlier, this.store.receiptsFor(earlier.id), sender)
			: null;
	}

	reply(sender: Agent, messageId: string, body: string, priority: Priority) {
		const original = this.store.getMessage(messageId);
		if (!original) throw new RpcError("not_found", `no message ${messageId}`);
		this.recipient(sender, original.id);
		const same = this.sameReply(sender, original.id, body.trim());
		if (same) return same;
		// A copy a peer delivered: the reply goes back to the sender's machine,
		// whoever sent it (an agent, the user, one that is offline now).
		if (this.store.originOf(original.id)) {
			const sender_ = this.registry.from(original.fromId, original.fromName);
			if (!sender_ || !isRemote(sender_))
				throw new RpcError(
					"gone",
					`${original.fromName} is no longer reachable`,
				);
			return this.send(
				sender,
				{
					to: original.fromId.includes(USER_PREFIX)
						? operatorAddr()
						: agentAddr(original.fromId),
					body,
					priority,
					replyTo: original.id,
					expectReply: false,
				},
				[sender_],
			);
		}
		const target = this.registry.deliveryAgent(original.fromId);
		if (target && target.status !== "gone")
			return this.send(
				sender,
				{
					to: agentAddr(target.id),
					body,
					priority,
					replyTo: original.id,
					expectReply: false,
				},
				[target],
			);
		// A human sender (the operator, or the user from the app) reads replies
		// later (`pulsar inbox`, the app); store it for them.
		const human = this.registry.human(original.fromId);
		if (human)
			return this.queueDirectReply(sender, original, human, body, priority, {
				to:
					human.id === OPERATOR_ID
						? operatorAddr()
						: operatorAddr(
								human.id.slice(
									human.id.indexOf(USER_PREFIX) + USER_PREFIX.length,
								),
							),
				offline: false,
			});
		if (original.fromId.startsWith("system:"))
			throw new RpcError("gone", `${original.fromName} is no longer online`);
		const offline = this.offlineRecipient(original, target);
		return this.queueDirectReply(sender, original, offline, body, priority, {
			to: agentAddr(offline.id),
			offline: true,
		});
	}

	private offlineRecipient(original: Message, target?: Agent): Agent {
		if (target) return target;
		const address = splitAddress(original.fromId);
		const recipientId =
			address?.machineId === this.store.machineId()
				? address.localId
				: original.fromId;
		const saved = this.store.loadIdentity(recipientId);
		return {
			...this.registry.senderOf({
				fromId: recipientId,
				fromName: original.fromName,
			}),
			id: recipientId,
			name: saved?.name ?? original.fromName,
			inbound: saved?.inbound ?? "accept",
			status: "gone",
		};
	}

	private queueDirectReply(
		sender: Agent,
		original: Message,
		recipient: Agent,
		body: string,
		priority: Priority,
		opts: { to: string; offline: boolean },
	) {
		const checked = this.checkBody(body);
		this.checkRate(sender, false);
		this.recordSend(sender, false);
		const message: Message = {
			id: newId("m"),
			threadId: original.threadId,
			fromId: sender.id,
			fromName: sender.name,
			to: opts.to,
			body: checked,
			priority: normalPriority(priority),
			replyTo: original.id,
			expectReply: false,
			createdAt: Date.now(),
		};
		this.store.addAddressedMessage(message, [recipient.id]);
		this.store.markReplied(sender.id, original.id, Date.now());
		const r = opts.offline
			? writeOfflineReceipt(this.store, message.id, recipient)
			: writeReceipt(this.store, message.id, recipient, "queued", null, null);
		this.events.emit("message", { message, recipients: [recipient.name] });
		this.waiters.resolveReplies(
			original.id,
			opts.offline
				? this.registry.deliveredTo(message, recipient, sender)
				: delivered(message, sender),
		);
		return opts.offline
			? this.sentView(message, [r], sender)
			: { message, receipts: [r] };
	}

	/** The session confirmed (`delivered`) or could not take (`queued`) a push. */
	ack(me: Agent, messageId: string, via: string) {
		this.recipient(me, messageId);
		writeReceipt(this.store, messageId, me, "delivered", via, null);
	}

	nack(me: Agent, messageId: string, reason: string) {
		this.recipient(me, messageId);
		writeReceipt(
			this.store,
			messageId,
			me,
			"queued",
			"extension",
			`the session could not take it: ${reason}`,
		);
	}

	/** Only a recipient acks or nacks: a receipt for anyone else would hand them the message. */
	private recipient(me: Agent, messageId: string) {
		if (
			!this.store.receipt(messageId, me.id) ||
			this.store.deliveryRevoked(messageId, me.id)
		)
			throw new RpcError("not_found", `no message ${messageId} for you`);
	}

	inbox(me: Agent, markRead: boolean, limit: number) {
		const messages = this.store.unread(
			me.id,
			limit,
			undefined,
			conversationScope(me),
		);
		if (markRead && messages.length) {
			this.store.markRead(
				me.id,
				messages.map((m) => m.id),
				Date.now(),
			);
			this.onRead(me, messages);
		}
		return {
			messages: messages.map((m) => {
				const d = this.registry.deliveredTo(m, me);
				const attempt = this.store.receipt(m.id, me.id)?.attempt ?? 1;
				return attempt > 1 ? { ...d, attempt } : d;
			}),
			held:
				me.inbound === "hold"
					? this.store.held(me.id, conversationScope(me)).length
					: 0,
			// Messages this agent acked and has not finished (reply or done).
			acked: this.store
				.pendingFor(me.id)
				.filter(
					(p) => p.receipt.state === "acked" && inConversation(me, p.resumeKey),
				)
				.map((p) => p.receipt.messageId),
			rooms: this.rooms ? this.rooms.inboxSummariesFor(me.id) : [],
		};
	}

	history(me: Agent, p: Record<string, unknown>) {
		const limit = clampInt(p.limit, 30, 1, 200);
		// Agents read this: no `[human operator]` look-alikes in bodies or names.
		const shown = (ms: Message[]) =>
			ms
				.map((raw) => this.registry.messageFor(raw, me))
				.map((m) => ({
					...m,
					body: neutralizeHumanTag(m.body),
					fromName: neutralizeHumanTag(m.fromName),
				}));
		const scope = me.id === OPERATOR_ID ? null : me.id;
		if (typeof p.threadId === "string" && p.threadId) {
			const messages = this.store.thread(p.threadId, limit, scope);
			if (!messages.length)
				throw new RpcError("not_found", `no thread ${p.threadId}`);
			return { messages: shown(messages) };
		}
		// A message id given as the search text (`inbox --query m_...`).
		const query = String(p.query ?? "").trim();
		const messageId =
			typeof p.messageId === "string" && p.messageId
				? p.messageId.trim()
				: MESSAGE_ID.test(query)
					? query
					: "";
		if (messageId) {
			const m = this.store.getMessage(messageId);
			// Another agents' thread reads as missing.
			if (
				!m ||
				(scope && m.fromId !== scope && !this.store.receipt(m.id, scope))
			)
				throw new RpcError("not_found", `no message ${messageId}`);
			return {
				messages: shown(this.store.thread(m.threadId, limit, scope)),
				receipts: this.sentView(
					m,
					this.store.receiptsFor(m.id),
					me,
				).receipts.filter(
					(r) => !scope || m.fromId === scope || r.agentId === scope,
				),
			};
		}
		return {
			messages: shown(this.store.search(scope, query, limit)),
		};
	}

	/**
	 * Blocks for the next message, an agent going idle (`idle:<name>`), or a
	 * reply (`reply:<message id>`). Answers at once when it already happened.
	 */
	wait(
		caller: Caller,
		me: Agent,
		p: Record<string, unknown>,
	): Promise<unknown> {
		const timeoutMs = clampInt(p.timeoutSeconds, 60, 1, 3600) * 1000;
		const forWhat = String(p.for ?? "message");
		const parsed = parseWaitTarget(forWhat);
		let kind: WaitKind = "message";
		let target: string | undefined;
		let child: Agent | undefined;
		let laneMode: "any" | "ready" | "done" | undefined;
		if (parsed.kind === "idle") {
			kind = "idle";
			const name = parsed.target;
			// Any agent in the pool; a remote one's idle comes from its home node's deltas.
			const matches = this.registry.resolveWaitTargets(name, me);
			const exactId = matches.find((candidate) => candidate.id === name);
			if (!exactId && matches.length > 1)
				throw new RpcError(
					"ambiguous",
					`"${name}" matches ${matches.length} agents. Wait for a specific ID, such as idle:${agentAddr(matches[0]!.id)}.`,
				);
			const agent = exactId ?? matches[0];
			if (!agent)
				throw new RpcError("no_recipients", `no live agent matches "${name}"`);
			if (agent.status === "idle" || agent.status === "gone")
				return Promise.resolve({ event: agent.status, agent: toPublic(agent) });
			if (this.registry.view(agent).capabilities?.status === false)
				throw new RpcError(
					"unsupported",
					`${agent.name} does not currently report turn status; wait for a reply instead`,
				);
			target = agent.id;
			if (splitSubagentId(target)) child = agent;
		} else if (parsed.kind === "reply") {
			kind = "reply";
			target = parsed.messageId;
			const message = this.store.getMessage(target);
			if (!message || (me.id !== OPERATOR_ID && message.fromId !== me.id))
				throw new RpcError("not_found", "unknown request");
			const existing = this.store.repliesTo(target)[0];
			if (existing)
				return Promise.resolve({
					event: "reply",
					message: this.registry.deliveredTo(existing, me),
				});
			if (message.fromId === me.id && message.tracked === 2) {
				const receipt = this.store.receiptsFor(target)[0];
				const event = receipt && terminalReplyEvent(receipt);
				if (event) return Promise.resolve({ event, receipt });
			}
		} else if (parsed.kind === "room") {
			if (!this.rooms) {
				throw new RpcError(
					"bad_request",
					`Wait target "${forWhat}" is not available yet.`,
				);
			}
			kind = "room";
			target = parsed.slug;
			if (typeof p.sinceSeq === "number") {
				const sinceSeq = Math.max(0, Math.trunc(p.sinceSeq));
				const existing = this.store
					.listRoomMessages(parsed.slug, { sinceSeq, limit: 20 })
					.find((m) => m.fromId !== me.id);
				if (existing) {
					this.store.updateRoomMemberReadSeq(parsed.slug, me.id, existing.seq);
					return Promise.resolve({
						event: "room",
						room: `room:${parsed.slug}`,
						roomMessage: existing,
					});
				}
			} else if (p.afterNow === false) {
				const existing = this.rooms.unreadSince(parsed.slug, me.id);
				if (existing) {
					this.store.updateRoomMemberReadSeq(parsed.slug, me.id, existing.seq);
					return Promise.resolve({
						event: "room",
						room: `room:${parsed.slug}`,
						roomMessage: existing,
					});
				}
			}
		} else if (parsed.kind === "lane") {
			if (!this.lanes) {
				throw new RpcError(
					"bad_request",
					`Wait target "${forWhat}" is not available yet.`,
				);
			}
			const mode = parsed.mode ?? "any";
			const existing = this.lanes.get(parsed.slug);
			if (existing) {
				this.lanes.reclaimDeadOwners(parsed.slug);
			} else if (mode === "any") {
				throw new RpcError("not_found", `No lane lane:${parsed.slug}.`);
			}
			if (existing && (mode === "ready" || mode === "done")) {
				const state = this.lanes.laneWaitState(parsed.slug);
				if (state.terminal) {
					return Promise.resolve({
						event: "lane",
						lane: `lane:${parsed.slug}`,
						action: "completed",
					});
				}
				if (mode === "ready" && state.readyCount > 0) {
					return Promise.resolve({
						event: "lane",
						lane: `lane:${parsed.slug}`,
						action: "ready",
					});
				}
			}
			kind = "lane";
			target = parsed.slug;
			laneMode = mode;
		} else {
			const queued = this.store.unread(
				me.id,
				1,
				undefined,
				conversationScope(me),
			)[0];
			if (queued) {
				this.store.markRead(me.id, [queued.id], Date.now());
				this.onRead(me, [queued]);
				return Promise.resolve({
					event: "message",
					message: this.registry.deliveredTo(queued, me),
				});
			}
		}
		return this.waiters.add(
			caller,
			me.id,
			kind,
			target,
			timeoutMs,
			child,
			conversationScope(me),
			laneMode,
		);
	}
}
