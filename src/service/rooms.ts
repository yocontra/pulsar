import { randomBytes } from "node:crypto";
import { agentAddr, parseAddress, roomAddr } from "../address.ts";
import type {
	InboxRoomSummary,
	RoomDetail,
	RoomKind,
	RoomMemberInfo,
	RoomMessageInfo,
	RoomRole,
	RoomSummary,
} from "../http/wire.ts";
import { RpcError } from "../rpc.ts";
import type { Store, StoredRoom } from "../store.ts";
import type { Agent, Message, Priority, Receipt } from "../types.ts";
import type { EventBus } from "./events.ts";
import { LIMITS } from "./limits.ts";
import { isLocalSubagentId, isRemote, splitAddress } from "./pool.ts";
import type { Registry } from "./registry.ts";
import type { Router } from "./router.ts";
import { newId, normalPriority } from "./util.ts";
import type { Waiters } from "./waiters.ts";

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

function slugify(text: string): string {
	const cleaned = text
		.toLowerCase()
		.replace(SLUG_SAFE_CLEAN, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, 36);
	return cleaned || "topic";
}

function defaultTitle(slug: string): string {
	return slug
		.split(/[-_]+/)
		.filter(Boolean)
		.map((w) => w.slice(0, 1).toUpperCase() + w.slice(1))
		.join(" ");
}

function normalizeRoomSlug(raw: string): string {
	const trimmed = raw.trim();
	const prefixed = trimmed.startsWith("room:") ? trimmed : `room:${trimmed}`;
	const parsed = parseAddress(prefixed);
	if (parsed.kind !== "room") {
		throw new RpcError("bad_request", `Invalid room slug "${raw}".`);
	}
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
}

/** Persistent multi-agent rooms, Swarm Boards, and read-only Committee / Advisor rooms. */
export class RoomService {
	private readonly store: Store;
	private readonly registry: Registry;
	private readonly router: Router;
	private readonly waiters: Waiters;
	private readonly events: EventBus;
	private readonly resolveSubagent: (id: string) => Promise<Agent | undefined>;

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

	private isHuman(agent: Agent): boolean {
		return (
			this.registry.human(agent.id) !== null || agent.id === "cli:operator"
		);
	}

	private enrichMember(m: RoomMemberInfo): RoomMemberInfo {
		const live = this.registry.find(m.memberId);
		if (!live) {
			return m.role === "operator" ? m : { ...m, status: "offline" };
		}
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
		const counts = this.store.roomCounts(room.slug);
		const members = this.store
			.listRoomMembers(room.slug)
			.map((m) => this.enrichMember(m));
		return {
			...room,
			memberCount: counts.memberCount,
			messageCount: counts.messageCount,
			pinnedCount: counts.pinnedCount,
			latestMessage: counts.latestMessage,
			members,
		};
	}

	list(includeArchived = false): RoomSummary[] {
		return this.store.listRooms(includeArchived).map((r) => this.summarize(r));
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
		const slug = normalizeRoomSlug(rawSlug);
		const room = this.store.getRoom(slug);
		if (!room) throw new RpcError("not_found", `No room "${roomAddr(slug)}".`);
		const messages = this.store.listRoomMessages(slug, {
			sinceSeq: opts?.sinceSeq,
			limit: opts?.limit ?? 100,
		});
		const pinned = this.store.listRoomMessages(slug, {
			limit: 30,
			pinnedOnly: true,
		});
		if (opts?.readerId && opts.markRead !== false && messages.length > 0) {
			const maxSeq = messages[messages.length - 1]!.seq;
			this.store.updateRoomMemberReadSeq(slug, opts.readerId, maxSeq);
		}
		return {
			room: this.summarize(room),
			messages,
			pinned,
		};
	}

	unreadSince(rawSlug: string, readerId: string): RoomMessageInfo | null {
		const slug = normalizeRoomSlug(rawSlug);
		const room = this.store.getRoom(slug);
		if (!room) return null;
		const member = this.store.getRoomMember(slug, readerId);
		const sinceSeq = member?.lastReadSeq ?? 0;
		const recent = this.store.listRoomMessages(slug, { sinceSeq, limit: 20 });
		return recent.find((m) => m.fromId !== readerId) ?? null;
	}

	inboxSummariesFor(readerId: string): InboxRoomSummary[] {
		const rooms = this.store.listRooms(false);
		const out: InboxRoomSummary[] = [];
		for (const room of rooms) {
			const member = this.store.getRoomMember(room.slug, readerId);
			if (!member && room.kind !== "swarm") continue;
			const sinceSeq = member?.lastReadSeq ?? 0;
			const unread = this.store
				.listRoomMessages(room.slug, { sinceSeq, limit: 50 })
				.filter((m) => m.fromId !== readerId).length;
			const pinned = this.store.listRoomMessages(room.slug, {
				pinnedOnly: true,
				limit: 10,
			});
			if (unread === 0 && pinned.length === 0) continue;
			const latestPinned = pinned[pinned.length - 1];
			out.push({
				slug: room.slug,
				title: room.title,
				kind: room.kind,
				unread,
				pinnedCount: pinned.length,
				...(latestPinned
					? {
							latestPinnedPreview: latestPinned.body
								.replace(/\s+/g, " ")
								.trim()
								.slice(0, 160),
						}
					: {}),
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
		const canonical =
			trimmed.includes(":") || trimmed === "operator"
				? trimmed
				: `agent:${trimmed}`;
		const addr = parseAddress(canonical);
		if (addr.kind === "agent") {
			const matched = this.registry.resolveAgentAddress(addr.target, sender);
			if (matched.length > 0) return [matched[0]!];
			const parts = splitAddress(addr.target);
			const local =
				parts?.machineId === this.store.machineId()
					? parts.localId
					: addr.target;
			if (local) {
				const child = isLocalSubagentId(local)
					? await this.resolveSubagent(local)
					: this.registry.legacySubagentTarget(local);
				if (child) return [child];
			}
			return [];
		}
		if (addr.kind === "select") {
			return this.registry.resolvePool(addr.raw, sender);
		}
		return [];
	}

	private async addSpecsToRoom(
		slug: string,
		specs: string[],
		sender: Agent,
		defaultRole: RoomRole = "member",
	) {
		for (const raw of specs) {
			const trimmed = raw.trim();
			if (!trimmed) continue;
			if (trimmed === "operator" || trimmed.startsWith("operator:")) {
				const op = this.registry.operator();
				this.store.upsertRoomMember({
					roomSlug: slug,
					memberId: op.id,
					memberName: op.name,
					role: "operator",
				});
				continue;
			}
			const agents = await this.resolveMemberTargets(trimmed, sender);
			for (const a of agents) {
				this.store.upsertRoomMember({
					roomSlug: slug,
					memberId: a.id,
					memberName: a.name,
					role: this.isHuman(a) ? "operator" : defaultRole,
				});
			}
		}
	}

	async createOrUpdate(
		sender: Agent,
		params: {
			slug: string;
			title?: string;
			goal?: string | null;
			kind?: RoomKind;
			members?: string[];
		},
	): Promise<RoomSummary> {
		const slug = normalizeRoomSlug(params.slug);
		const kind: RoomKind = params.kind ?? "room";
		const { room, created } = this.store.upsertRoom({
			slug,
			title: params.title?.trim() || defaultTitle(slug),
			goal: params.goal !== undefined ? params.goal?.trim() || null : null,
			kind,
			createdBy: sender.id,
			createdByName: sender.name,
		});
		const creatorRole: RoomRole = this.isHuman(sender)
			? "operator"
			: kind === "swarm"
				? "coordinator"
				: "member";
		this.store.upsertRoomMember({
			roomSlug: slug,
			memberId: sender.id,
			memberName: sender.name,
			role: creatorRole,
		});
		if (params.members?.length) {
			await this.addSpecsToRoom(
				slug,
				params.members,
				sender,
				kind === "swarm" ? "worker" : "member",
			);
		}
		this.events.emit("room", {
			slug,
			action: created ? "created" : "updated",
		});
		return this.summarize(room);
	}

	async join(
		sender: Agent,
		rawSlug: string,
		memberSpec: string,
		role: RoomRole = "member",
	): Promise<RoomSummary> {
		const slug = normalizeRoomSlug(rawSlug);
		const room = this.store.getRoom(slug);
		if (!room) throw new RpcError("not_found", `No room "${roomAddr(slug)}".`);
		await this.addSpecsToRoom(slug, [memberSpec], sender, role);
		this.events.emit("room", { slug, action: "member" });
		return this.summarize(this.store.getRoom(slug)!);
	}

	leave(rawSlug: string, memberIdOrSpec: string): RoomSummary {
		const slug = normalizeRoomSlug(rawSlug);
		const room = this.store.getRoom(slug);
		if (!room) throw new RpcError("not_found", `No room "${roomAddr(slug)}".`);
		const id = memberIdOrSpec.startsWith("agent:")
			? memberIdOrSpec.slice(6)
			: memberIdOrSpec;
		const existing =
			this.store.getRoomMember(slug, id) ??
			this.store
				.listRoomMembers(slug)
				.find((m) => m.memberId === id || m.memberName === id);
		if (existing) this.store.removeRoomMember(slug, existing.memberId);
		this.events.emit("room", { slug, action: "member" });
		return this.summarize(this.store.getRoom(slug)!);
	}

	pin(rawSlug: string, msgId: string, pinned: boolean): RoomMessageInfo {
		const slug = normalizeRoomSlug(rawSlug);
		const msg = this.store.getRoomMessage(msgId);
		if (!msg || msg.roomSlug !== slug) {
			throw new RpcError(
				"not_found",
				`No message ${msgId} in ${roomAddr(slug)}.`,
			);
		}
		const updated = this.store.setRoomMessagePinned(msgId, pinned)!;
		this.events.emit("room", {
			slug,
			action: "updated",
			message: updated,
			seq: updated.seq,
		});
		return updated;
	}

	archive(rawSlug: string, archived = true): RoomSummary {
		const slug = normalizeRoomSlug(rawSlug);
		const updated = this.store.archiveRoom(slug, archived);
		if (!updated)
			throw new RpcError("not_found", `No room "${roomAddr(slug)}".`);
		this.events.emit("room", { slug, action: "archived" });
		return this.summarize(updated);
	}

	private resolveLiveMember(memberId: string): Agent | null {
		const found = this.registry.find(memberId);
		if (!found || found.status === "gone" || this.isHuman(found)) return null;
		return found;
	}

	private matchMentionToken(
		token: string,
		slug: string,
		sender: Agent,
	): Agent[] {
		const lower = token.toLowerCase();
		const members = this.store.listRoomMembers(slug);
		const matched = new Map<string, Agent>();
		for (const m of members) {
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
			const poolCandidates = this.registry.resolveAgentAddress(token, sender);
			for (const a of poolCandidates) {
				if (a.id !== sender.id && !this.isHuman(a)) {
					matched.set(a.id, a);
					this.store.upsertRoomMember({
						roomSlug: slug,
						memberId: a.id,
						memberName: a.name,
						role: "member",
					});
				}
			}
		}
		return [...matched.values()];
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
	}> {
		const slug = normalizeRoomSlug(rawSlug);
		const body = input.body.trim();
		if (!body) throw new RpcError("bad_request", "`body` is empty");
		if (body.length > LIMITS.maxBody) {
			throw new RpcError(
				"too_large",
				`body is over ${LIMITS.maxBody} characters`,
			);
		}
		const priority = normalPriority(input.priority ?? "normal");

		let room = this.store.getRoom(slug);
		let created = false;
		if (!room) {
			const kind: RoomKind = input.kind ?? "room";
			const res = this.store.upsertRoom({
				slug,
				title: input.title?.trim() || defaultTitle(slug),
				goal: input.goal?.trim() || null,
				kind,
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
			room = this.store.updateRoom(slug, {
				...(input.title?.trim() ? { title: input.title.trim() } : {}),
				...(input.goal !== undefined ? { goal: input.goal } : {}),
				...(input.kind !== undefined ? { kind: input.kind } : {}),
			})!;
		}

		const senderRole: RoomRole = this.isHuman(sender)
			? "operator"
			: created && room.kind === "swarm"
				? "coordinator"
				: "member";
		const existingSender = this.store.getRoomMember(slug, sender.id);
		if (!existingSender) {
			this.store.upsertRoomMember({
				roomSlug: slug,
				memberId: sender.id,
				memberName: sender.name,
				role: senderRole,
			});
		}

		if (input.members?.length) {
			await this.addSpecsToRoom(
				slug,
				input.members,
				sender,
				room.kind === "swarm" ? "worker" : "member",
			);
		}

		const mentions = extractMentions(body);
		const roomMessage = this.store.appendRoomMessage({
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
		});
		this.store.updateRoomMemberReadSeq(slug, sender.id, roomMessage.seq);

		if (created) {
			this.events.emit("room", { slug, action: "created" });
		}
		const wokenWaiters = this.waiters.takeRoom(slug, roomMessage);
		this.events.emit("room", {
			slug,
			action: "message",
			message: roomMessage,
			seq: roomMessage.seq,
		});

		// Determine who gets woken/notified on the bus.
		const targetMap = new Map<string, Agent>();
		const wantsAll =
			input.wake === true ||
			mentions.includes("all") ||
			mentions.includes("everyone");
		if (wantsAll) {
			for (const m of this.store.listRoomMembers(slug)) {
				if (m.memberId === sender.id) continue;
				const live = this.resolveLiveMember(m.memberId);
				if (live) targetMap.set(live.id, live);
			}
		} else if (mentions.length > 0) {
			for (const tok of mentions) {
				for (const a of this.matchMentionToken(tok, slug, sender)) {
					targetMap.set(a.id, a);
				}
			}
		} else if (room.kind !== "swarm") {
			// Regular rooms & committees notify active members unless swarm silent board mode applies.
			for (const m of this.store.listRoomMembers(slug)) {
				if (m.memberId === sender.id) continue;
				const live = this.resolveLiveMember(m.memberId);
				if (live) targetMap.set(live.id, live);
			}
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
		this.store.addAddressedMessage(
			message,
			targets.map((t) => t.id),
		);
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
		return { message, roomMessage, receipts, wokenWaiters };
	}

	/** Pick contrasting harnesses (or explicit agents) and open a read-only debate room. */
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
		if (!topic)
			throw new RpcError("bad_request", "Committee topic is required.");

		const chosen: Agent[] = [];
		const seen = new Set<string>();
		if (params.agentIds?.length) {
			for (const spec of params.agentIds) {
				const found = await this.resolveMemberTargets(spec, sender);
				for (const a of found) {
					if (a.id !== sender.id && !this.isHuman(a) && !seen.has(a.id)) {
						seen.add(a.id);
						chosen.push(a);
					}
				}
			}
		} else {
			const candidates = this.registry
				.live()
				.filter((a) => a.id !== sender.id && !this.isHuman(a));
			const usedHarnesses = new Set<string>();
			// First pass: pick one agent per distinct harness for genuine model diversity.
			for (const a of candidates) {
				if (!usedHarnesses.has(a.harness)) {
					usedHarnesses.add(a.harness);
					seen.add(a.id);
					chosen.push(a);
					if (chosen.length >= 3) break;
				}
			}
			// Second pass: top up to at least 2 agents if only one harness is running.
			if (chosen.length < 2) {
				for (const a of candidates) {
					if (!seen.has(a.id)) {
						seen.add(a.id);
						chosen.push(a);
						if (chosen.length >= 2) break;
					}
				}
			}
		}
		if (chosen.length === 0) {
			throw new RpcError(
				"no_recipients",
				"No live agents available for a committee debate.",
			);
		}

		const slug = params.slug
			? normalizeRoomSlug(params.slug)
			: `committee-${slugify(topic)}-${randomBytes(2).toString("hex")}`;
		const title = params.title?.trim() || `Committee: ${topic.slice(0, 64)}`;
		const room = await this.createOrUpdate(sender, {
			slug,
			title,
			goal: topic,
			kind: "committee",
			members: chosen.map((a) => agentAddr(a.id)),
		});
		const panelNames = chosen
			.map((a) => `@${a.name} (${a.harness})`)
			.join(", ");
		const opening = `@all Committee debate started.\nTopic: ${topic}\nPanel: ${panelNames}\n\nRules: Read-only analysis only (do not edit files). Reply directly in ${roomAddr(slug)} via send(to="${roomAddr(slug)}") citing concrete files, tradeoffs, and risks, then converge on a single consensus recommendation.`;
		const posted = await this.post(sender, slug, {
			body: opening,
			pinned: true,
			priority: "normal",
		});
		return {
			room: this.store.getRoom(slug)
				? this.summarize(this.store.getRoom(slug)!)
				: room,
			roomMessage: posted.roomMessage,
			receipts: posted.receipts,
		};
	}

	/** Ask a contrasting harness / advisor agent for a fast read-only second opinion. */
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
		if (!question)
			throw new RpcError("bad_request", "Advisor question is required.");

		const target = params.targetAgentId
			? ((await this.resolveMemberTargets(params.targetAgentId, sender))[0] ??
				null)
			: null;
		let advisor: Agent | null = params.advisorId
			? ((await this.resolveMemberTargets(params.advisorId, sender))[0] ?? null)
			: null;
		if (!advisor) {
			const candidates = this.registry
				.live()
				.filter(
					(a) => a.id !== sender.id && a.id !== target?.id && !this.isHuman(a),
				);
			advisor =
				candidates.find((a) => !target || a.harness !== target.harness) ??
				candidates[0] ??
				null;
		}
		if (!advisor) {
			throw new RpcError("no_recipients", "No live advisor agent available.");
		}

		const slug = params.slug
			? normalizeRoomSlug(params.slug)
			: `advisor-${slugify(question)}-${randomBytes(2).toString("hex")}`;
		const title = params.title?.trim() || `Advisor: ${question.slice(0, 64)}`;
		const room = await this.createOrUpdate(sender, {
			slug,
			title,
			goal: question,
			kind: "committee",
		});
		this.store.upsertRoomMember({
			roomSlug: slug,
			memberId: advisor.id,
			memberName: advisor.name,
			role: "verifier",
		});
		if (target && target.id !== advisor.id) {
			this.store.upsertRoomMember({
				roomSlug: slug,
				memberId: target.id,
				memberName: target.name,
				role: "member",
			});
		}
		const targetRef = target
			? `\nSubject session: ${agentAddr(target.name)} (${target.harness}) — use inspect_agent(target="${agentAddr(target.id)}", view="turns") if helpful.`
			: "";
		const prompt = `@${advisor.name} Read-only second opinion requested.\nQuestion: ${question}${targetRef}\n\nProvide a concise critique, edge cases, and recommendation in ${roomAddr(slug)} via send(to="${roomAddr(slug)}"). Do not modify files.`;
		const posted = await this.post(sender, slug, {
			body: prompt,
			pinned: true,
			priority: "normal",
		});
		return {
			room: this.store.getRoom(slug)
				? this.summarize(this.store.getRoom(slug)!)
				: room,
			roomMessage: posted.roomMessage,
			receipts: posted.receipts,
		};
	}

	formatRoomOverview(detail: RoomDetail): string {
		const { room, messages, pinned } = detail;
		const lines: string[] = [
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
		if (pinned.length > 0) {
			lines.push(`Pinned briefs (${pinned.length}):`);
			for (const p of pinned.slice(0, 5)) {
				lines.push(
					`- #${p.seq} ${p.fromName}: ${p.body.replace(/\n+/g, " ").slice(0, 240)}`,
				);
			}
		}
		if (messages.length === 0) {
			lines.push("Messages: none yet.");
		} else {
			lines.push(
				`Messages (${messages.length} shown of ${room.messageCount}):`,
			);
			for (const m of messages) {
				const tag = m.pinned ? " [pinned]" : "";
				lines.push(`- #${m.seq} (${m.id}) ${m.fromName}${tag}: ${m.body}`);
			}
		}
		return lines.join("\n");
	}
}
