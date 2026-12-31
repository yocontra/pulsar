import { randomBytes } from "node:crypto";
import { parseAddress, roomAddr } from "../address.ts";
import { agentAddr } from "../agent-addr.ts";
import { type BlockSchemaLookup, validateMessageBlocks } from "../blocks.ts";
import type {
	InboxRoomSummary,
	MessageProvenance,
	RoomDetail,
	RoomKind,
	RoomMemberInfo,
	RoomMessageInfo,
	RoomRole,
	RoomSummary,
} from "../http/wire.ts";
import { fail, failActionable } from "../rpc.ts";
import type { StoredRoom } from "../store.ts";
import type { Agent, Message, Priority, Receipt } from "../types.ts";
import { LIMITS } from "./limits.ts";
import {
	type BusDeps,
	defined,
	deliverToTargets,
	newId,
	normalPriority,
	resolveAgentOrSubagent,
} from "./util.ts";

const SLUG_SAFE_CLEAN = /[^a-z0-9_-]+/g;
const MENTION_RE = /(?:^|[\s(])@([a-zA-Z0-9._:@/-]{1,64})/g;

export function extractMentions(body: string): string[] {
	const found = new Set<string>();
	for (const match of body.matchAll(MENTION_RE)) {
		const raw = match[1]?.replace(/[.,!?;:)]+$/, "");
		if (raw) found.add(raw.toLowerCase());
	}
	return [...found];
}

const slugify = (text: string) =>
	text
		.toLowerCase()
		.replace(SLUG_SAFE_CLEAN, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, 36) || "topic";

const defaultTitle = (slug: string) =>
	slug
		.split(/[-_]+/)
		.filter(Boolean)
		.map((w) => w.slice(0, 1).toUpperCase() + w.slice(1))
		.join(" ");

function normalizeRoomSlug(raw: string): string {
	const trimmed = raw.trim();
	const parsed = parseAddress(
		trimmed.startsWith("room:") ? trimmed : `room:${trimmed}`,
	);
	if (parsed.kind !== "room")
		fail("bad_request", `Invalid room slug "${raw}".`);
	return parsed.slug;
}

export interface RoomPostInput {
	body: string;
	title?: string;
	goal?: string | null;
	kind?: RoomKind;
	members?: string[];
	priority?: Priority;
	pinned?: boolean;
	replyTo?: string | null;
	expectReply?: boolean;
	wake?: boolean;
	afterSeq?: number;
	idempotencyKey?: string | null;
	provenance?: MessageProvenance | null;
	labels?: Record<string, string>;
}

const AUTHOR_LABEL_PREFIX = "pulsar.author.";

function sanitizeRoomLabels(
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

export class RoomService {
	private readonly d: BusDeps;
	private readonly resolveSubagent: (id: string) => Promise<Agent | undefined>;
	private blockSchemaLookup?: BlockSchemaLookup;

	constructor(d: BusDeps) {
		this.d = d;
		this.resolveSubagent = d.resolveSubagent ?? (async () => undefined);
	}

	setBlockSchemaLookup(fn: BlockSchemaLookup): void {
		this.blockSchemaLookup = fn;
	}

	private isHuman = (agent: Agent) =>
		this.d.registry.human(agent.id) !== null || agent.id === "cli:operator";

	private roleForSender(sender: Agent, asCoordinator: boolean): RoomRole {
		return this.isHuman(sender)
			? "operator"
			: asCoordinator
				? "coordinator"
				: "member";
	}

	private enrichMember(m: RoomMemberInfo): RoomMemberInfo {
		const live = this.d.registry.find(m.memberId);
		if (!live) return m.role === "operator" ? m : { ...m, status: "offline" };
		return {
			...m,
			memberName: live.name,
			harness: live.harness,
			status: live.status === "gone" ? "offline" : live.status,
			machine: live.machine,
			activity: live.activity,
		};
	}

	private summarize(room: StoredRoom): RoomSummary {
		const counts = this.d.store.roomCounts(room.slug);
		return {
			...room,
			memberCount: counts.memberCount,
			messageCount: counts.messageCount,
			pinnedCount: counts.pinnedCount,
			latestMessage: counts.latestMessage,
			members: this.d.store
				.listRoomMembers(room.slug)
				.map((m) => this.enrichMember(m)),
		};
	}

	list(includeArchived = false): RoomSummary[] {
		return this.d.store
			.listRooms(includeArchived)
			.map((r) => this.summarize(r));
	}

	private requireRoom(rawSlug: string) {
		const slug = normalizeRoomSlug(rawSlug);
		const room = this.d.store.getRoom(slug);
		if (!room) fail("not_found", `No room "${roomAddr(slug)}".`);
		return { slug, room };
	}

	private upsertMember(slug: string, a: Agent, role: RoomRole) {
		this.d.store.upsertRoomMember({
			roomSlug: slug,
			memberId: a.id,
			memberName: a.name,
			role,
		});
	}

	get(
		rawSlug: string,
		opts?: {
			sinceSeq?: number;
			limit?: number;
			readerId?: string;
			markRead?: boolean;
		},
	): RoomDetail {
		const { slug, room } = this.requireRoom(rawSlug);
		const messages = this.d.store.listRoomMessages(slug, {
			sinceSeq: opts?.sinceSeq,
			limit: opts?.limit ?? 100,
		});
		const pinned = this.d.store.listRoomMessages(slug, {
			limit: 30,
			pinnedOnly: true,
		});
		if (opts?.readerId && opts.markRead !== false && messages.length > 0)
			this.d.store.updateRoomMemberReadSeq(
				slug,
				opts.readerId,
				messages[messages.length - 1]!.seq,
			);
		return { room: this.summarize(room), messages, pinned };
	}

	unreadSince(rawSlug: string, readerId: string): RoomMessageInfo | null {
		const slug = normalizeRoomSlug(rawSlug);
		if (!this.d.store.getRoom(slug)) return null;
		const sinceSeq =
			this.d.store.getRoomMember(slug, readerId)?.lastReadSeq ?? 0;
		return (
			this.d.store.listRoomMessages(slug, {
				sinceSeq,
				limit: 1,
				notFromId: readerId,
			})[0] ?? null
		);
	}

	inboxSummariesFor(readerId: string): InboxRoomSummary[] {
		const out: InboxRoomSummary[] = [];
		for (const room of this.d.store.listRooms(false)) {
			const member = this.d.store.getRoomMember(room.slug, readerId);
			if (!member && room.kind !== "swarm") continue;
			const sinceSeq = member?.lastReadSeq ?? 0;
			const unread = this.d.store.listRoomMessages(room.slug, {
				sinceSeq,
				limit: 50,
				notFromId: readerId,
			}).length;
			const pinned = this.d.store.listRoomMessages(room.slug, {
				pinnedOnly: true,
				limit: 10,
			});
			if (!unread && !pinned.length) continue;
			const latestPinned = pinned.at(-1);
			out.push({
				slug: room.slug,
				title: room.title,
				kind: room.kind,
				unread,
				pinnedCount: pinned.length,
				...(latestPinned && {
					latestPinnedPreview: latestPinned.body
						.replace(/\s+/g, " ")
						.trim()
						.slice(0, 160),
				}),
			});
		}
		return out;
	}

	private async resolveMemberTargets(
		spec: string,
		sender: Agent,
	): Promise<Agent[]> {
		const trimmed = spec.trim();
		if (!trimmed) return [];
		const addr = parseAddress(
			trimmed.includes(":") || trimmed === "operator"
				? trimmed
				: `agent:${trimmed}`,
		);
		if (addr.kind === "agent")
			return (
				await resolveAgentOrSubagent(
					this.d.store,
					this.d.registry,
					this.resolveSubagent,
					addr.target,
					sender,
					false,
				)
			).slice(0, 1);
		return addr.kind === "select"
			? this.d.registry.resolvePool(addr.raw, sender)
			: [];
	}

	private async addSpecsToRoom(
		slug: string,
		specs: string[],
		sender: Agent,
		defaultRole: RoomRole,
		replaceRole = false,
	) {
		for (const raw of specs) {
			const trimmed = raw.trim();
			if (!trimmed) continue;
			if (trimmed === "operator" || trimmed.startsWith("operator:")) {
				this.upsertMember(slug, this.d.registry.operator(), "operator");
				continue;
			}
			for (const a of await this.resolveMemberTargets(trimmed, sender))
				this.upsertMember(
					slug,
					a,
					this.isHuman(a)
						? "operator"
						: (!replaceRole && this.d.store.getRoomMember(slug, a.id)?.role) ||
								defaultRole,
				);
		}
	}

	async createOrUpdate(
		sender: Agent,
		params: {
			slug: string;
			createOnly?: boolean;
			title?: string;
			goal?: string | null;
			kind?: RoomKind;
			members?: string[];
		},
	): Promise<RoomSummary> {
		const slug = normalizeRoomSlug(params.slug);
		const existing = this.d.store.getRoom(slug);
		if (params.createOnly && existing)
			fail(
				"conflict",
				"This group address is already in use. Choose another slug.",
			);
		const goal =
			params.goal !== undefined ? params.goal?.trim() || null : undefined;
		const created = !existing;
		const room = existing
			? this.d.store.updateRoom(
					slug,
					defined({
						title: params.title?.trim() || undefined,
						goal,
						kind: params.kind,
						archived: false,
					}),
				)!
			: this.d.store.upsertRoom({
					slug,
					title: params.title?.trim() || defaultTitle(slug),
					goal: goal ?? null,
					kind: params.kind ?? "room",
					createdBy: sender.id,
					createdByName: sender.name,
				}).room;
		const kind = room.kind;
		if (created || !this.d.store.getRoomMember(slug, sender.id))
			this.upsertMember(
				slug,
				sender,
				this.roleForSender(sender, kind === "swarm"),
			);
		if (params.members?.length)
			await this.addSpecsToRoom(
				slug,
				params.members,
				sender,
				kind === "swarm" ? "worker" : "member",
			);
		this.d.events.emit("room", {
			slug,
			action: created ? "created" : "updated",
		});
		return this.summarize(room);
	}

	async join(
		sender: Agent,
		rawSlug: string,
		memberSpec: string,
		role?: RoomRole,
	): Promise<RoomSummary> {
		const { slug } = this.requireRoom(rawSlug);
		await this.addSpecsToRoom(
			slug,
			[memberSpec],
			sender,
			role ?? "member",
			role !== undefined,
		);
		this.d.events.emit("room", { slug, action: "member" });
		return this.summarize(this.d.store.getRoom(slug)!);
	}

	leave(rawSlug: string, memberIdOrSpec: string): RoomSummary {
		const { slug } = this.requireRoom(rawSlug);
		const id = memberIdOrSpec.startsWith("agent:")
			? memberIdOrSpec.slice(6)
			: memberIdOrSpec;
		const existing =
			this.d.store.getRoomMember(slug, id) ??
			this.d.store
				.listRoomMembers(slug)
				.find((m) => m.memberId === id || m.memberName === id);
		if (existing) this.d.store.removeRoomMember(slug, existing.memberId);
		this.d.events.emit("room", { slug, action: "member" });
		return this.summarize(this.d.store.getRoom(slug)!);
	}

	pin(rawSlug: string, msgId: string, pinned: boolean): RoomMessageInfo {
		const slug = normalizeRoomSlug(rawSlug);
		const msg = this.d.store.getRoomMessage(msgId);
		if (!msg || msg.roomSlug !== slug)
			fail("not_found", `No message ${msgId} in ${roomAddr(slug)}.`);
		const updated = this.d.store.setRoomMessagePinned(msgId, pinned)!;
		this.d.events.emit("room", {
			slug,
			action: "updated",
			message: updated,
			seq: updated.seq,
		});
		return updated;
	}

	updateMessageLabels(
		rawSlug: string,
		msgId: string,
		actorId: string,
		patch: Record<string, string>,
	): RoomMessageInfo {
		const slug = normalizeRoomSlug(rawSlug);
		const msg = this.d.store.getRoomMessage(msgId);
		if (!msg || msg.roomSlug !== slug)
			fail("not_found", `No message ${msgId} in ${roomAddr(slug)}.`);
		const clean = sanitizeRoomLabels(patch);
		for (const key of Object.keys(clean)) {
			if (key.startsWith(AUTHOR_LABEL_PREFIX) && msg.fromId !== actorId) {
				fail(
					"forbidden",
					`Label "${key}" is author-only and can only be set by ${msg.fromName}.`,
				);
			}
		}
		const merged = { ...(msg.labels ?? {}), ...clean };
		const updated = this.d.store.setRoomMessageLabels(msgId, merged)!;
		this.d.events.emit("room", {
			slug,
			action: "updated",
			message: updated,
			seq: updated.seq,
		});
		return updated;
	}

	archive(rawSlug: string, archived = true): RoomSummary {
		const slug = normalizeRoomSlug(rawSlug);
		const updated = this.d.store.archiveRoom(slug, archived);
		if (!updated) fail("not_found", `No room "${roomAddr(slug)}".`);
		this.d.events.emit("room", { slug, action: "archived" });
		return this.summarize(updated);
	}

	private resolveLiveMember(memberId: string): Agent | null {
		const found = this.d.registry.find(memberId);
		return found && found.status !== "gone" && !this.isHuman(found)
			? found
			: null;
	}

	private matchMentionToken(
		token: string,
		slug: string,
		sender: Agent,
	): Agent[] {
		const lower = token.toLowerCase();
		const matched = new Map<string, Agent>();
		for (const m of this.d.store.listRoomMembers(slug)) {
			if (m.memberId === sender.id) continue;
			const short = m.memberName.split("@")[0]?.toLowerCase() ?? "";
			if (
				m.memberId.toLowerCase() === lower ||
				m.memberName.toLowerCase() === lower ||
				(short && short === lower)
			) {
				const live = this.resolveLiveMember(m.memberId);
				if (live) matched.set(live.id, live);
			}
		}
		if (matched.size === 0) {
			for (const a of this.d.registry.resolveAgentAddress(token, sender)) {
				if (a.id !== sender.id && !this.isHuman(a)) {
					matched.set(a.id, a);
					this.upsertMember(slug, a, "member");
				}
			}
		}
		return [...matched.values()];
	}

	private beforeSendHook?: (ctx: {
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
	}) => Promise<{
		body: string;
		priority: Priority;
		labels?: Record<string, string>;
	}>;

	setBeforeSendRunner(fn: NonNullable<RoomService["beforeSendHook"]>): void {
		this.beforeSendHook = fn;
	}

	async post(
		sender: Agent,
		rawSlug: string,
		input: RoomPostInput,
	): Promise<{
		message: Message;
		roomMessage: RoomMessageInfo;
		receipts: Receipt[];
		wokenWaiters?: number;
		deduplicated?: boolean;
	}> {
		const slug = normalizeRoomSlug(rawSlug);
		const rawBody = input.body.trim();
		if (!rawBody) fail("bad_request", "`body` is empty");
		if (rawBody.length > LIMITS.maxBody)
			fail("too_large", `body is over ${LIMITS.maxBody} characters`);
		const idempotencyKey =
			typeof input.idempotencyKey === "string" && input.idempotencyKey.trim()
				? input.idempotencyKey.trim().slice(0, 128)
				: null;
		if (idempotencyKey) {
			const existing = this.d.store.findRoomMessageByIdempotency(
				slug,
				sender.id,
				idempotencyKey,
			);
			if (existing) {
				return {
					message: {
						id: existing.id,
						threadId: roomAddr(slug),
						fromId: existing.fromId,
						fromName: existing.fromName,
						to: roomAddr(slug),
						body: existing.body,
						priority: normalPriority(input.priority ?? "normal"),
						replyTo: existing.replyTo,
						expectReply: false,
						createdAt: existing.createdAt,
					},
					roomMessage: existing,
					receipts: [],
					wokenWaiters: 0,
					deduplicated: true,
				};
			}
		}
		const validatedBlocks = validateMessageBlocks(
			rawBody,
			this.blockSchemaLookup,
		);
		if (validatedBlocks.errors.length > 0) {
			const first = validatedBlocks.errors[0]!;
			failActionable(
				"bad_request",
				"invalid_block",
				`Invalid structured block "${first.id}" at ${first.path}: ${first.message}`,
				undefined,
				{ blockErrors: validatedBlocks.errors },
			);
		}
		const rawPriority = normalPriority(input.priority ?? "normal");
		const rawLabels = sanitizeRoomLabels(input.labels);
		const hookRes = this.beforeSendHook
			? await this.beforeSendHook({
					kind: "room",
					fromId: sender.id,
					fromName: sender.name,
					to: roomAddr(slug),
					body: rawBody,
					priority: rawPriority,
					replyTo: input.replyTo ?? null,
					roomSlug: slug,
					...(input.provenance?.source
						? { source: input.provenance.source }
						: {}),
					...(rawLabels ? { labels: rawLabels } : {}),
				})
			: { body: rawBody, priority: rawPriority, labels: rawLabels };
		const body = hookRes.body;
		const priority = hookRes.priority;
		const { blocks } =
			body === rawBody
				? validatedBlocks
				: validateMessageBlocks(body, this.blockSchemaLookup);

		let room = this.d.store.getRoom(slug);
		let created = false;
		if (!room) {
			const res = this.d.store.upsertRoom({
				slug,
				title: input.title?.trim() || defaultTitle(slug),
				goal: input.goal?.trim() || null,
				kind: input.kind ?? "room",
				createdBy: sender.id,
				createdByName: sender.name,
			});
			room = res.room;
			created = res.created;
		} else if (
			input.title !== undefined ||
			input.goal !== undefined ||
			input.kind !== undefined
		) {
			room = this.d.store.updateRoom(
				slug,
				defined({
					title: input.title?.trim() || undefined,
					goal: input.goal,
					kind: input.kind,
				}),
			)!;
		}

		if (!this.d.store.getRoomMember(slug, sender.id))
			this.upsertMember(
				slug,
				sender,
				this.roleForSender(sender, created && room.kind === "swarm"),
			);
		if (input.members?.length) {
			await this.addSpecsToRoom(
				slug,
				input.members,
				sender,
				room.kind === "swarm" ? "worker" : "member",
			);
		}

		const labels = sanitizeRoomLabels({
			...(rawLabels ?? {}),
			...(hookRes.labels ?? {}),
		});
		const provenance: MessageProvenance | null = input.provenance
			? {
					actor: input.provenance.actor?.trim() || sender.id,
					...(input.provenance.via !== undefined
						? { via: input.provenance.via }
						: {}),
					...(input.provenance.source !== undefined
						? { source: input.provenance.source }
						: {}),
				}
			: null;
		const mentions = extractMentions(body);
		let roomMessage: RoomMessageInfo;
		let deduplicated = false;
		try {
			const res = this.d.store.appendRoomMessageGuarded(
				{
					id: newId("rm"),
					roomSlug: slug,
					fromId: sender.id,
					fromName: sender.name,
					fromHarness: this.isHuman(sender) ? null : sender.harness,
					fromKind: this.isHuman(sender) ? "operator" : "agent",
					body,
					mentions,
					replyTo: input.replyTo ?? null,
					pinned: Boolean(input.pinned),
					idempotencyKey,
					blocks: blocks.length ? blocks : null,
					provenance,
					labels,
				},
				{ afterSeq: input.afterSeq },
			);
			if (res.status === "conflict") {
				const seq = Math.trunc(input.afterSeq!);
				failActionable(
					"conflict",
					"newer_message",
					`Room ${roomAddr(slug)} has ${res.newerMessages.length} newer message(s) after seq ${seq}.`,
					[`pulsar room get ${slug} --since ${seq}`],
					{ newerMessages: res.newerMessages },
				);
			}
			roomMessage = res.message;
			deduplicated = res.status === "deduplicated";
		} catch (err) {
			if (idempotencyKey) {
				const dup = this.d.store.findRoomMessageByIdempotency(
					slug,
					sender.id,
					idempotencyKey,
				);
				if (dup) {
					return {
						message: {
							id: dup.id,
							threadId: roomAddr(slug),
							fromId: dup.fromId,
							fromName: dup.fromName,
							to: roomAddr(slug),
							body: dup.body,
							priority,
							replyTo: dup.replyTo,
							expectReply: false,
							createdAt: dup.createdAt,
						},
						roomMessage: dup,
						receipts: [],
						wokenWaiters: 0,
						deduplicated: true,
					};
				}
			}
			throw err;
		}
		if (deduplicated) {
			return {
				message: {
					id: roomMessage.id,
					threadId: roomAddr(slug),
					fromId: roomMessage.fromId,
					fromName: roomMessage.fromName,
					to: roomAddr(slug),
					body: roomMessage.body,
					priority,
					replyTo: roomMessage.replyTo,
					expectReply: false,
					createdAt: roomMessage.createdAt,
				},
				roomMessage,
				receipts: [],
				wokenWaiters: 0,
				deduplicated: true,
			};
		}
		this.d.store.updateRoomMemberReadSeq(slug, sender.id, roomMessage.seq);
		if (created) this.d.events.emit("room", { slug, action: "created" });
		const wokenWaiters = this.d.waiters.takeRoom(slug, roomMessage);
		this.d.events.emit("room", {
			slug,
			action: "message",
			message: roomMessage,
			seq: roomMessage.seq,
		});

		const targetMap = new Map<string, Agent>();
		const wantsAll =
			input.wake === true ||
			mentions.includes("all") ||
			mentions.includes("everyone");
		if (wantsAll || (mentions.length === 0 && room.kind !== "swarm")) {
			for (const m of this.d.store.listRoomMembers(slug)) {
				if (m.memberId === sender.id) continue;
				const live = this.resolveLiveMember(m.memberId);
				if (live) targetMap.set(live.id, live);
			}
		} else if (mentions.length > 0) {
			for (const tok of mentions)
				for (const a of this.matchMentionToken(tok, slug, sender))
					targetMap.set(a.id, a);
		}

		const targets = [...targetMap.values()];
		if (targets.length === 0 || priority === "fyi") {
			return {
				message: {
					id: roomMessage.id,
					threadId: roomAddr(slug),
					fromId: sender.id,
					fromName: sender.name,
					to: roomAddr(slug),
					body,
					priority,
					replyTo: null,
					expectReply: false,
					createdAt: roomMessage.createdAt,
				},
				roomMessage,
				receipts: [],
				wokenWaiters,
			};
		}

		const message: Message = {
			id: newId("m"),
			threadId: roomAddr(slug),
			fromId: sender.id,
			fromName: sender.name,
			to: roomAddr(slug),
			body: `[${roomAddr(slug)} #${roomMessage.seq}] ${body}`,
			priority,
			replyTo: null,
			expectReply: Boolean(input.expectReply),
			createdAt: Date.now(),
		};
		this.d.store.addAddressedMessage(
			message,
			targets.map((t) => t.id),
		);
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
		return { message, roomMessage, receipts, wokenWaiters };
	}

	private makeSlug(raw: string | undefined, prefix: string, topic: string) {
		return raw
			? normalizeRoomSlug(raw)
			: `${prefix}-${slugify(topic)}-${randomBytes(2).toString("hex")}`;
	}

	private async postCommitteeBrief(
		sender: Agent,
		slug: string,
		title: string,
		goal: string,
		body: string,
		members?: string[],
		extraMembers?: Array<{ agent: Agent; role: RoomRole }>,
	) {
		const room = await this.createOrUpdate(sender, {
			slug,
			title,
			goal,
			kind: "committee",
			...defined({ members }),
		});
		for (const m of extraMembers ?? [])
			this.upsertMember(slug, m.agent, m.role);
		const posted = await this.post(sender, slug, {
			body,
			pinned: true,
			priority: "normal",
		});
		const latest = this.d.store.getRoom(slug);
		return {
			room: latest ? this.summarize(latest) : room,
			roomMessage: posted.roomMessage,
			receipts: posted.receipts,
		};
	}

	async startCommittee(
		sender: Agent,
		params: {
			topic: string;
			slug?: string;
			title?: string;
			agentIds?: string[];
		},
	): Promise<{
		room: RoomSummary;
		roomMessage: RoomMessageInfo;
		receipts: Receipt[];
	}> {
		const topic = params.topic.trim();
		if (!topic) fail("bad_request", "Committee topic is required.");
		const chosen: Agent[] = [];
		const seen = new Set<string>();
		if (params.agentIds?.length) {
			for (const spec of params.agentIds) {
				for (const a of await this.resolveMemberTargets(spec, sender)) {
					if (a.id !== sender.id && !this.isHuman(a) && !seen.has(a.id)) {
						seen.add(a.id);
						chosen.push(a);
					}
				}
			}
		} else {
			const candidates = this.d.registry
				.live()
				.filter((a) => a.id !== sender.id && !this.isHuman(a));
			const used = new Set<string>();
			for (const a of candidates) {
				if (used.has(a.harness)) continue;
				used.add(a.harness);
				seen.add(a.id);
				chosen.push(a);
				if (chosen.length >= 3) break;
			}
			for (const a of candidates) {
				if (chosen.length >= 2) break;
				if (!seen.has(a.id)) {
					seen.add(a.id);
					chosen.push(a);
				}
			}
		}
		if (!chosen.length)
			fail("no_recipients", "No live agents available for a committee debate.");
		const slug = this.makeSlug(params.slug, "committee", topic);
		const panelNames = chosen
			.map((a) => `@${a.name} (${a.harness})`)
			.join(", ");
		return this.postCommitteeBrief(
			sender,
			slug,
			params.title?.trim() || `Committee: ${topic.slice(0, 64)}`,
			topic,
			`@all Committee debate started.\nTopic: ${topic}\nPanel: ${panelNames}\n\nRules: Read-only analysis only (do not edit files). Reply directly in ${roomAddr(slug)} via send(to="${roomAddr(slug)}") citing concrete files, tradeoffs, and risks, then converge on a single consensus recommendation.`,
			chosen.map((a) => agentAddr(a.id)),
		);
	}

	async startAdvisor(
		sender: Agent,
		params: {
			question: string;
			targetAgentId?: string;
			advisorId?: string;
			slug?: string;
			title?: string;
		},
	): Promise<{
		room: RoomSummary;
		roomMessage: RoomMessageInfo;
		receipts: Receipt[];
	}> {
		const question = params.question.trim();
		if (!question) fail("bad_request", "Advisor question is required.");
		const named = async (spec?: string) => {
			if (!spec) return null;
			const [agent] = await this.resolveMemberTargets(spec, sender);
			return agent ?? fail("no_recipients", `No live agent matches "${spec}".`);
		};
		const target = await named(params.targetAgentId);
		let advisor = await named(params.advisorId);
		if (!advisor) {
			const candidates = this.d.registry
				.live()
				.filter(
					(a) => a.id !== sender.id && a.id !== target?.id && !this.isHuman(a),
				);
			advisor =
				candidates.find((a) => !target || a.harness !== target.harness) ??
				candidates[0] ??
				null;
		}
		if (!advisor) fail("no_recipients", "No live advisor agent available.");
		const slug = this.makeSlug(params.slug, "advisor", question);
		const extra: Array<{ agent: Agent; role: RoomRole }> = [
			{ agent: advisor, role: "verifier" },
			...(target && target.id !== advisor.id
				? [{ agent: target, role: "member" as RoomRole }]
				: []),
		];
		const targetRef = target
			? `\nSubject session: ${agentAddr(target.name)} (${target.harness}) — use inspect_agent(target="${agentAddr(target.id)}", view="turns") if helpful.`
			: "";
		return this.postCommitteeBrief(
			sender,
			slug,
			params.title?.trim() || `Advisor: ${question.slice(0, 64)}`,
			question,
			`@${advisor.name} Read-only second opinion requested.\nQuestion: ${question}${targetRef}\n\nProvide a concise critique, edge cases, and recommendation in ${roomAddr(slug)} via send(to="${roomAddr(slug)}"). Do not modify files.`,
			undefined,
			extra,
		);
	}

	formatRoomOverview(detail: RoomDetail): string {
		const { room, messages, pinned } = detail;
		const lines = [
			`${roomAddr(room.slug)} · ${room.title} [${room.kind}]${room.archived ? " (archived)" : ""}`,
		];
		if (room.goal) lines.push(`Goal: ${room.goal}`);
		lines.push(
			`Roster (${room.members.length}): ${
				room.members.length
					? room.members
							.map(
								(m) =>
									`${m.memberName} (${m.role}${m.status ? `, ${m.status}` : ""})`,
							)
							.join(", ")
					: "none"
			}`,
		);
		if (pinned.length) {
			lines.push(`Pinned briefs (${pinned.length}):`);
			for (const p of pinned.slice(0, 5))
				lines.push(
					`- #${p.seq} ${p.fromName}: ${p.body.replace(/\n+/g, " ").slice(0, 240)}`,
				);
		}
		if (!messages.length) lines.push("Messages: none yet.");
		else {
			lines.push(
				`Messages (${messages.length} shown of ${room.messageCount}):`,
			);
			for (const m of messages)
				lines.push(
					`- #${m.seq} (${m.id}) ${m.fromName}${m.pinned ? " [pinned]" : ""}: ${m.body}`,
				);
		}
		return lines.join("\n");
	}
}
