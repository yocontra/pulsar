import { AsyncLocalStorage } from "node:async_hooks";
import { operatorAddr, parseAddress, parseWaitTarget } from "../address.ts";
import { agentAddr } from "../agent-addr.ts";
import type { HitlPayload, RoomKind } from "../http/wire.ts";
import { neutralizeHumanTag } from "../human-tag.ts";
import { fail } from "../rpc.ts";
import { isBroadcast, matches, parseSelector } from "../selector.ts";
import type { Agent, Message, Priority, Receipt } from "../types.ts";
import { CLOSED_REQUEST_STATES } from "../types.ts";
import { type Caller, OPERATOR_ID } from "./caller.ts";
import { terminalReplyEvent, trackLevel } from "./delivery.ts";
import { INTERVALS, LIMITS } from "./limits.ts";
import { isRemote, splitAddress, splitSubagentId } from "./pool.ts";
import { USER_PREFIX } from "./registry.ts";
import type { RoomService } from "./rooms.ts";
import { conversationScope, inConversation } from "./session-history.ts";
import {
	type BusDeps,
	clampInt,
	defined,
	delivered,
	deliverToTargets,
	newId,
	normalPriority,
	resolveAgentOrSubagent,
	resolveSubagentFallback,
	toPublic,
	writeOfflineReceipt,
	writeReceipt,
} from "./util.ts";
import type { WaitKind } from "./waiters.ts";

export interface SendInput {
	imageRefs?: string[];
	payload?: HitlPayload;
	to: string;
	body: string;
	priority: Priority;
	replyTo: string | null;
	expectReply: boolean;
	source?: string;
	labels?: Record<string, string>;
	room?: {
		title?: string;
		goal?: string | null;
		kind?: RoomKind;
		members?: string[];
		pinned?: boolean;
		wake?: boolean;
	};
}

const OPERATOR_WORDS = new Set([
	"operator",
	"human",
	"user",
	"human operator",
	"the operator",
	"the user",
	"my operator",
]);

function aliasKey(name: string): string {
	return name
		.trim()
		.replace(/^["'@]+|["']+$/g, "")
		.trim()
		.toLowerCase();
}

const MESSAGE_ID = /^m_[a-z0-9]+$/;
const SEND_LOG_SWEEP = 1000;

export type BeforeSendDecision =
	| { action: "allow" }
	| {
			action: "modify";
			body?: string;
			priority?: Priority;
			labels?: Readonly<Record<string, string>>;
	  }
	| { action: "reject"; reason: string; respond?: string };

export type BeforeSendHookRunner = (ctx: {
	kind: "send" | "reply" | "operator" | "room";
	fromId: string;
	fromName: string;
	to: string;
	body: string;
	priority: Priority;
	replyTo: string | null;
	roomSlug?: string;
	source?: string;
	labels?: Readonly<Record<string, string>>;
	depth: number;
}) => BeforeSendDecision | Promise<BeforeSendDecision>;

const MAX_BEFORE_SEND_DEPTH = 4;
const BEFORE_SEND_TIMEOUT_MS = 2000;

export class Mailbox {
	private readonly d: BusDeps;
	private sendLog = new Map<string, number[]>();
	private readonly resolveSubagent: (id: string) => Promise<Agent | undefined>;
	private readonly beforeSendHooks = new Set<BeforeSendHookRunner>();
	private readonly beforeSendDepth = new AsyncLocalStorage<number>();
	onRead: (agent: Agent, messages: Message[]) => void = () => {};
	rooms?: RoomService;
	lanes?: import("./lanes.ts").LanesService;
	hitl?: import("./hitl.ts").HitlService;

	constructor(d: BusDeps) {
		this.d = d;
		this.resolveSubagent = d.resolveSubagent ?? (async () => undefined);
	}

	addBeforeSendHook(fn: BeforeSendHookRunner): () => void {
		this.beforeSendHooks.add(fn);
		return () => {
			this.beforeSendHooks.delete(fn);
		};
	}

	async runBeforeSendHooks(ctx: {
		kind: "send" | "reply" | "operator" | "room";
		fromId: string;
		fromName: string;
		to: string;
		body: string;
		priority: Priority;
		replyTo: string | null;
		roomSlug?: string;
		source?: string;
		labels?: Readonly<Record<string, string>>;
	}): Promise<{
		body: string;
		priority: Priority;
		labels: Record<string, string>;
	}> {
		const initialLabels: Record<string, string> = { ...(ctx.labels ?? {}) };
		if (this.beforeSendHooks.size === 0) {
			return { body: ctx.body, priority: ctx.priority, labels: initialLabels };
		}
		const currentDepth = this.beforeSendDepth.getStore() ?? 0;
		if (currentDepth >= MAX_BEFORE_SEND_DEPTH) {
			fail("rate_limited", "message hook re-entry depth exceeded");
		}
		const nextDepth = currentDepth + 1;
		let body = ctx.body;
		let priority = ctx.priority;
		let labels: Record<string, string> = initialLabels;
		return this.beforeSendDepth.run(nextDepth, async () => {
			for (const hook of [...this.beforeSendHooks]) {
				let decision: Awaited<ReturnType<BeforeSendHookRunner>> | undefined;
				let timer: ReturnType<typeof setTimeout> | undefined;
				try {
					decision = await Promise.race([
						Promise.resolve(
							hook({
								...ctx,
								body,
								priority,
								labels: { ...labels },
								depth: nextDepth,
							}),
						),
						new Promise<undefined>((resolve) => {
							timer = setTimeout(
								() => resolve(undefined),
								BEFORE_SEND_TIMEOUT_MS,
							);
							timer.unref?.();
						}),
					]);
				} catch {
					continue;
				} finally {
					if (timer) clearTimeout(timer);
				}
				if (!decision || decision.action === "allow") continue;
				if (decision.action === "reject") {
					const reason = decision.reason || "message blocked by plugin";
					fail("forbidden", reason, {
						reason,
						...(typeof decision.respond === "string"
							? { respond: decision.respond }
							: {}),
					});
				}
				if (decision.action === "modify") {
					if (typeof decision.body === "string") body = decision.body;
					if (decision.priority) priority = normalPriority(decision.priority);
					if (
						decision.labels &&
						typeof decision.labels === "object" &&
						!Array.isArray(decision.labels)
					) {
						labels = { ...labels, ...decision.labels };
					}
				}
			}
			return { body: this.checkBody(body), priority, labels };
		});
	}

	private checkBody(raw: string): string {
		const body = raw.trim();
		if (!body) fail("bad_request", "`body` is empty");
		if (body.length > LIMITS.maxBody)
			fail("too_large", `body is over ${LIMITS.maxBody} characters`);
		return body;
	}

	private sendTimes(senderId: string, broadcast: boolean): number[] {
		const now = Date.now();
		if (this.sendLog.size > SEND_LOG_SWEEP) {
			for (const [key, log] of this.sendLog)
				if (!log.some((t) => now - t < INTERVALS.rateWindowMs))
					this.sendLog.delete(key);
		}
		const key = broadcast ? `${senderId}#*` : senderId;
		const log = (this.sendLog.get(key) ?? []).filter(
			(t) => now - t < INTERVALS.rateWindowMs,
		);
		if (log.length) this.sendLog.set(key, log);
		else this.sendLog.delete(key);
		return log;
	}

	private rateKeys(sender: Agent): Array<{ key: string; scale: number }> {
		const keys = [{ key: sender.id, scale: 1 }];
		if (sender.pid) keys.push({ key: `pid:${sender.pid}`, scale: 1 });
		if (sender.id !== OPERATOR_ID && !sender.id.startsWith(USER_PREFIX))
			keys.push({ key: "agents:*", scale: LIMITS.allAgentsFactor });
		return keys;
	}

	private checkRate(sender: Agent, broadcast: boolean) {
		const cap = broadcast ? LIMITS.broadcastsPerMinute : LIMITS.sendsPerMinute;
		for (const { key, scale } of this.rateKeys(sender))
			if (this.sendTimes(key, broadcast).length >= cap * scale)
				fail(
					"rate_limited",
					broadcast
						? `at most ${LIMITS.broadcastsPerMinute} broadcasts a minute`
						: `at most ${LIMITS.sendsPerMinute} messages a minute`,
				);
	}

	private recordSend(sender: Agent, broadcast: boolean) {
		for (const { key } of this.rateKeys(sender)) {
			const log = this.sendTimes(key, broadcast);
			log.push(Date.now());
			this.sendLog.set(broadcast ? `${key}#*` : key, log);
		}
	}

	async send(
		sender: Agent,
		input: SendInput,
		resolved?: Agent[],
		confirmedId?: string,
	): Promise<{ message: Message; receipts: Receipt[] }> {
		if (!input.to.trim())
			fail(
				"bad_request",
				"`to` is required: agent:<name-or-id>, operator, or select:<terms>.",
			);
		const rawBody = this.checkBody(input.body);
		const rawPriority = normalPriority(input.priority);
		if (confirmedId) {
			const prior = this.d.store.getMessage(confirmedId);
			if (prior) {
				if (
					prior.fromId !== sender.id ||
					prior.to !== input.to ||
					prior.body !== rawBody ||
					prior.priority !== rawPriority ||
					prior.expectReply !== input.expectReply
				)
					fail(
						"forbidden",
						"This send was already committed with different content.",
					);
				return {
					message: prior,
					receipts: this.d.store.receiptsFor(confirmedId),
				};
			}
		}
		const addr = resolved ? null : parseAddress(input.to);
		// A room post and an operator reply run the hooks themselves.
		const hooksLater =
			addr?.kind === "room" ||
			(addr?.kind === "operator" && !(input.payload && this.hitl));
		const hookRes = hooksLater
			? { body: rawBody, priority: rawPriority }
			: await this.runBeforeSendHooks({
					kind: input.replyTo ? "reply" : "send",
					fromId: sender.id,
					fromName: sender.name,
					to: input.to,
					body: rawBody,
					priority: rawPriority,
					replyTo: input.replyTo,
					...(input.source ? { source: input.source } : {}),
					...(input.labels ? { labels: input.labels } : {}),
				});
		const body = hookRes.body;
		const priority = hookRes.priority;
		const validatedPayload =
			input.payload !== undefined
				? this.hitl
					? this.hitl.validatePayload(input.payload)
					: input.payload
				: undefined;
		if (
			validatedPayload?.kind === "secret" &&
			parseAddress(input.to).kind !== "operator"
		)
			fail(
				"bad_request",
				"Secret release requests can only be sent to operator.",
			);
		let broadcast = false;
		let targets: Agent[] = [];
		if (!addr) {
			targets = [...new Map(resolved?.map((t) => [t.id, t])).values()];
			const rawSel = input.to.startsWith("select:")
				? input.to.slice(7)
				: input.to;
			broadcast = isBroadcast(parseSelector(rawSel));
		} else {
			if (addr.kind === "operator") {
				if (this.d.registry.human(sender.id))
					fail("no_recipients", `no live agent matches "${input.to}".`);
				return await this.toOperator(
					sender,
					validatedPayload ? { ...input, payload: validatedPayload } : input,
					addr.login,
					{ body, priority },
				);
			}
			if (addr.kind === "room") {
				if (!this.rooms)
					fail(
						"bad_request",
						`Shared rooms (${input.to}) are not available yet.`,
					);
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
				fail(
					"bad_request",
					`Use the ${addr.kind} tool for ${addr.kind}: addresses.`,
				);
			if (addr.kind === "agent") {
				targets = await resolveAgentOrSubagent(
					this.d.store,
					this.d.registry,
					this.resolveSubagent,
					addr.target,
					sender,
				);
				if (targets.length > 1)
					fail(
						"ambiguous",
						`"${input.to}" matches ${targets.length} agents: ${targets
							.slice(0, 5)
							.map((t) => agentAddr(t.id))
							.join(", ")}. Pass an exact agent:<id>.`,
					);
			} else {
				broadcast = isBroadcast(addr.selector);
				targets = this.d.registry.resolvePool(addr.raw, sender);
				if (!targets.length && addr.selector.kind !== "all") {
					const exact =
						addr.selector.kind === "name"
							? addr.selector.value
							: addr.selector.terms.find(
									(term) => term.key === "id" && !/[*|]/.test(term.value),
								)?.value;
					const child = exact
						? await resolveSubagentFallback(
								this.d.store,
								this.d.registry,
								this.resolveSubagent,
								exact,
								sender.id,
							)
						: undefined;
					if (
						child &&
						(addr.selector.kind === "name" ||
							matches(this.d.registry.view(child), {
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
		if (
			!input.replyTo &&
			targets.some((target) => !this.d.registry.canDiscover(sender, target))
		)
			fail("no_recipients", "no eligible recipient");
		if (targets.length === 0)
			fail(
				"no_recipients",
				`no live agent matches "${input.to}". Call list_agents to see who is online.`,
			);
		this.checkRate(sender, broadcast);
		this.recordSend(sender, broadcast);

		const parent = input.replyTo
			? this.d.store.getMessage(input.replyTo)
			: null;
		if (input.replyTo) {
			if (!parent) fail("not_found", "unknown parent message");
			if (!(sender.id.startsWith(USER_PREFIX) && parent.to === "operator"))
				this.recipient(sender, parent.id);
			if (targets.length !== 1 || targets[0]?.id !== parent.fromId)
				fail("forbidden", "a reply can only reach its original sender");
			const same = this.sameReply(sender, parent.id, body);
			if (same) return same;
		}
		const tracked = trackLevel(input.expectReply, targets.length, broadcast);
		const message: Message = {
			...defined({
				imageRefs: input.imageRefs,
				payload: validatedPayload,
				tracked: tracked || undefined,
			}),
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
		};
		this.d.store.addAddressedMessage(
			message,
			targets.map((target) => target.id),
		);
		if (parent) this.d.store.markReplied(sender.id, parent.id, Date.now());
		this.d.events.emit("message", {
			message,
			recipients: targets.map((t) => t.name),
		});

		const receipts = await deliverToTargets(
			this.d.router,
			message,
			sender,
			targets,
		);
		if (parent)
			this.d.waiters.resolveReplies(
				parent.id,
				this.d.registry.deliveredTo(message, targets[0]!, sender),
			);
		return this.sentView(message, receipts, sender);
	}

	private sentView(message: Message, receipts: Receipt[], sender: Agent) {
		const view = this.d.registry.messageFor(message, sender, sender);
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

	private async toOperator(
		sender: Agent,
		input: SendInput,
		login?: string,
		hooked?: { body: string; priority: Priority },
	): Promise<{ message: Message; receipts: Receipt[] }> {
		const recent = this.d.store.fromHumansTo(sender.id, 5);
		const want = login ? aliasKey(login) : null;
		const matching = want
			? recent.filter((m) => this.operatorAliases([m]).has(want))
			: recent;
		if (new Set(matching.map((m) => m.fromId)).size > 1)
			fail(
				"bad_request",
				"Several operators sent messages. Reply with the original message ID.",
			);
		const latest = matching[0];
		if (input.payload && this.hitl) {
			const checked = hooked ? hooked.body : this.checkBody(input.body);
			const prio = hooked ? hooked.priority : normalPriority(input.priority);
			this.checkRate(sender, false);
			this.recordSend(sender, false);
			const op = this.d.registry.operator();
			const message: Message = {
				id: newId("m"),
				threadId: latest?.threadId ?? newId("t"),
				fromId: sender.id,
				fromName: sender.name,
				to: operatorAddr(),
				body: checked,
				priority: prio,
				replyTo: latest?.id ?? null,
				expectReply: true,
				createdAt: Date.now(),
				payload: input.payload,
			};
			this.d.store.addAddressedMessage(message, [OPERATOR_ID]);
			const state = latest && this.d.store.receipt(latest.id, sender.id)?.state;
			if (latest && !(state && CLOSED_REQUEST_STATES.has(state)))
				this.d.store.markReplied(sender.id, latest.id, Date.now());
			const req = this.hitl.createRequest({
				messageId: message.id,
				agentId: sender.id,
				agentName: sender.name,
				body: message.body,
				payload: input.payload,
			});
			this.d.registry.setNeedsYou(sender.id, {
				reason: "asked",
				detail: req.title ?? message.body.slice(0, 120),
			});
			const r = writeReceipt(
				this.d.store,
				message.id,
				op,
				"delivered",
				"hitl",
				req.id,
			);
			this.d.events.emit("message", { message, recipients: ["operator"] });
			return { message, receipts: [r] };
		}
		if (!latest)
			fail(
				"no_recipients",
				`No message from ${input.to} has reached you. To answer your human operator, use respond <message id> state=reply text=<answer>, with the id from the "reply: respond m_..." line at the end of their message.`,
			);
		return this.reply(sender, latest.id, input.body, input.priority);
	}

	private operatorAliases(messages: Message[]): Set<string> {
		const names = new Set(OPERATOR_WORDS);
		for (const m of messages) {
			const login = m.fromId.slice(
				m.fromId.indexOf(USER_PREFIX) + USER_PREFIX.length,
			);
			const human = this.d.registry.from(m.fromId, m.fromName);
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

	private sameReply(
		sender: Agent,
		parentId: string,
		body: string,
	): { message: Message; receipts: Receipt[] } | null {
		const earlier = this.d.store
			.repliesTo(parentId)
			.find((m) => m.fromId === sender.id);
		if (earlier && earlier.body !== body)
			fail("conflict", "this recipient already answered the message");
		if (!earlier) {
			const state = this.d.store.receipt(parentId, sender.id)?.state;
			if (state && CLOSED_REQUEST_STATES.has(state))
				fail("conflict", "this request is closed");
		}
		return earlier
			? this.sentView(earlier, this.d.store.receiptsFor(earlier.id), sender)
			: null;
	}

	reply(sender: Agent, messageId: string, body: string, priority: Priority) {
		const original = this.d.store.getMessage(messageId);
		if (!original) fail("not_found", `no message ${messageId}`);
		this.recipient(sender, original.id);
		const same = this.sameReply(sender, original.id, body.trim());
		if (same) return same;
		const forward = (to: string, t: Agent) =>
			this.send(
				sender,
				{ to, body, priority, replyTo: original.id, expectReply: false },
				[t],
			);
		if (this.d.store.originOf(original.id)) {
			const remote = this.d.registry.from(original.fromId, original.fromName);
			if (!remote || !isRemote(remote))
				fail("gone", `${original.fromName} is no longer reachable`);
			return forward(
				original.fromId.includes(USER_PREFIX)
					? operatorAddr()
					: agentAddr(original.fromId),
				remote,
			);
		}
		const target = this.d.registry.deliveryAgent(original.fromId);
		if (target && target.status !== "gone")
			return forward(agentAddr(target.id), target);
		const human = this.d.registry.human(original.fromId);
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
			fail("gone", `${original.fromName} is no longer online`);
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
			address?.machineId === this.d.store.machineId()
				? address.localId
				: original.fromId;
		const saved = this.d.store.loadIdentity(recipientId);
		return {
			...this.d.registry.senderOf({
				fromId: recipientId,
				fromName: original.fromName,
			}),
			id: recipientId,
			name: saved?.name ?? original.fromName,
			inbound: saved?.inbound ?? "accept",
			status: "gone",
		};
	}

	private async queueDirectReply(
		sender: Agent,
		original: Message,
		recipient: Agent,
		body: string,
		priority: Priority,
		opts: { to: string; offline: boolean },
	) {
		const hookRes = await this.runBeforeSendHooks({
			kind: "reply",
			fromId: sender.id,
			fromName: sender.name,
			to: opts.to,
			body: this.checkBody(body),
			priority: normalPriority(priority),
			replyTo: original.id,
		});
		const checked = hookRes.body;
		// Another reply can arrive while the hooks run.
		const same = this.sameReply(sender, original.id, checked);
		if (same) return same;
		this.checkRate(sender, false);
		this.recordSend(sender, false);
		const message: Message = {
			id: newId("m"),
			threadId: original.threadId,
			fromId: sender.id,
			fromName: sender.name,
			to: opts.to,
			body: checked,
			priority: hookRes.priority,
			replyTo: original.id,
			expectReply: false,
			createdAt: Date.now(),
		};
		this.d.store.addAddressedMessage(message, [recipient.id]);
		this.d.store.markReplied(sender.id, original.id, Date.now());
		const r = opts.offline
			? writeOfflineReceipt(this.d.store, message.id, recipient)
			: writeReceipt(this.d.store, message.id, recipient, "queued", null, null);
		this.d.events.emit("message", { message, recipients: [recipient.name] });
		this.d.waiters.resolveReplies(
			original.id,
			opts.offline
				? this.d.registry.deliveredTo(message, recipient, sender)
				: delivered(message, sender),
		);
		return opts.offline
			? this.sentView(message, [r], sender)
			: { message, receipts: [r] };
	}

	ack(me: Agent, messageId: string, via: string) {
		this.recipient(me, messageId);
		writeReceipt(this.d.store, messageId, me, "delivered", via, null);
	}

	nack(me: Agent, messageId: string, reason: string) {
		this.recipient(me, messageId);
		writeReceipt(
			this.d.store,
			messageId,
			me,
			"queued",
			"extension",
			`the session could not take it: ${reason}`,
		);
	}

	private recipient(me: Agent, messageId: string) {
		if (
			!this.d.store.receipt(messageId, me.id) ||
			this.d.store.deliveryRevoked(messageId, me.id)
		)
			fail("not_found", `no message ${messageId} for you`);
	}

	inbox(me: Agent, markRead: boolean, limit: number) {
		const messages = this.d.store.unread(
			me.id,
			limit,
			undefined,
			conversationScope(me),
		);
		if (markRead && messages.length) {
			this.d.store.markRead(
				me.id,
				messages.map((m) => m.id),
				Date.now(),
			);
			this.onRead(me, messages);
		}
		return {
			messages: messages.map((m) => {
				const d = this.d.registry.deliveredTo(m, me);
				const attempt = this.d.store.receipt(m.id, me.id)?.attempt ?? 1;
				return attempt > 1 ? { ...d, attempt } : d;
			}),
			held:
				me.inbound === "hold"
					? this.d.store.held(me.id, conversationScope(me)).length
					: 0,
			acked: this.d.store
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
		const shown = (ms: Message[]) =>
			ms
				.map((raw) => this.d.registry.messageFor(raw, me))
				.map((m) => ({
					...m,
					body: neutralizeHumanTag(m.body),
					fromName: neutralizeHumanTag(m.fromName),
				}));
		const scope = me.id === OPERATOR_ID ? null : me.id;
		if (typeof p.threadId === "string" && p.threadId) {
			const messages = this.d.store.thread(p.threadId, limit, scope);
			if (!messages.length) fail("not_found", `no thread ${p.threadId}`);
			return { messages: shown(messages) };
		}
		const query = String(p.query ?? "").trim();
		const messageId =
			typeof p.messageId === "string" && p.messageId
				? p.messageId.trim()
				: MESSAGE_ID.test(query)
					? query
					: "";
		if (messageId) {
			const m = this.d.store.getMessage(messageId);
			if (
				!m ||
				(scope && m.fromId !== scope && !this.d.store.receipt(m.id, scope))
			)
				fail("not_found", `no message ${messageId}`);
			const recent = this.d.store.thread(m.threadId, limit, scope);
			return {
				// A long thread can be cut before the message that was asked for.
				messages: shown(
					recent.some((x) => x.id === m.id) ? recent : [m, ...recent.slice(1)],
				),
				receipts: this.sentView(
					m,
					this.d.store.receiptsFor(m.id),
					me,
				).receipts.filter(
					(r) => !scope || m.fromId === scope || r.agentId === scope,
				),
			};
		}
		return { messages: shown(this.d.store.search(scope, query, limit)) };
	}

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
			const matches = this.d.registry.resolveWaitTargets(name, me);
			const exactId = matches.find((c) => c.id === name);
			if (!exactId && matches.length > 1)
				fail(
					"ambiguous",
					`"${name}" matches ${matches.length} agents. Wait for a specific ID, such as idle:${agentAddr(matches[0]!.id)}.`,
				);
			const agent = exactId ?? matches[0];
			if (!agent) fail("no_recipients", `no live agent matches "${name}"`);
			if (agent.status === "idle" || agent.status === "gone")
				return Promise.resolve({ event: agent.status, agent: toPublic(agent) });
			if (this.d.registry.view(agent).capabilities?.status === false)
				fail(
					"unsupported",
					`${agent.name} does not currently report turn status; wait for a reply instead`,
				);
			target = agent.id;
			if (splitSubagentId(target)) child = agent;
		} else if (parsed.kind === "reply") {
			kind = "reply";
			target = parsed.messageId;
			const message = this.d.store.getMessage(target);
			if (!message || (me.id !== OPERATOR_ID && message.fromId !== me.id))
				fail("not_found", "unknown request");
			const existing = this.d.store.repliesTo(target)[0];
			if (existing)
				return Promise.resolve({
					event: "reply",
					message: this.d.registry.deliveredTo(existing, me),
				});
			if (message.fromId === me.id && message.tracked === 2) {
				const receipt = this.d.store.receiptsFor(target)[0];
				const event = receipt && terminalReplyEvent(receipt);
				if (event) return Promise.resolve({ event, receipt });
			}
		} else if (parsed.kind === "room") {
			if (!this.rooms)
				fail("bad_request", `Wait target "${forWhat}" is not available yet.`);
			kind = "room";
			target = parsed.slug;
			const existing =
				typeof p.sinceSeq === "number"
					? this.d.store.listRoomMessages(parsed.slug, {
							sinceSeq: Math.max(0, Math.trunc(p.sinceSeq)),
							limit: 1,
							notFromId: me.id,
						})[0]
					: p.afterNow === false
						? this.rooms.unreadSince(parsed.slug, me.id)
						: null;
			if (existing) {
				this.d.store.updateRoomMemberReadSeq(parsed.slug, me.id, existing.seq);
				return Promise.resolve({
					event: "room",
					room: `room:${parsed.slug}`,
					roomMessage: existing,
				});
			}
		} else if (parsed.kind === "lane") {
			if (!this.lanes)
				fail("bad_request", `Wait target "${forWhat}" is not available yet.`);
			const mode = parsed.mode ?? "any";
			const existing = this.lanes.get(parsed.slug);
			if (existing) this.lanes.reclaimDeadOwners(parsed.slug);
			else if (mode === "any")
				fail("not_found", `No lane lane:${parsed.slug}.`);
			if (existing && (mode === "ready" || mode === "done")) {
				const st = this.lanes.laneWaitState(parsed.slug);
				const act = st.terminal
					? "completed"
					: mode === "ready" && st.readyCount > 0
						? "ready"
						: null;
				if (act)
					return Promise.resolve({
						event: "lane",
						lane: `lane:${parsed.slug}`,
						action: act,
					});
			}
			kind = "lane";
			target = parsed.slug;
			laneMode = mode;
		} else {
			const queued = this.d.store.unread(
				me.id,
				1,
				undefined,
				conversationScope(me),
			)[0];
			if (queued) {
				this.d.store.markRead(me.id, [queued.id], Date.now());
				this.onRead(me, [queued]);
				return Promise.resolve({
					event: "message",
					message: this.d.registry.deliveredTo(queued, me),
				});
			}
		}
		return this.d.waiters.add(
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
