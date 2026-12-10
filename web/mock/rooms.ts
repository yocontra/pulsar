import type {
	AgentRow,
	Priority,
	Receipt,
	RoomDetail,
	RoomKind,
	RoomMemberInfo,
	RoomMessageInfo,
	RoomRole,
	RoomSummary,
	ServerEvents,
} from "../../src/http/wire.ts";
import { matches, parseSelector } from "../../src/selector.ts";
import type { Message } from "../../src/types.ts";
import { agentById, agents, FIX, type MockAgent } from "./data.ts";
import { badRequest, intParam, json, jsonBody, notFound } from "./http.ts";
import { streams, write } from "./sse.ts";

let rowFn: (a: MockAgent) => AgentRow = () => {
	throw new Error("rooms row helper not wired");
};
export function setRoomsRowHelper(fn: (a: MockAgent) => AgentRow) {
	rowFn = fn;
}
const row = (a: MockAgent) => rowFn(a);

interface MockRoom {
	slug: string;
	title: string;
	goal: string | null;
	kind: RoomKind;
	createdBy: string;
	createdByName: string;
	archived: boolean;
	createdAt: number;
	updatedAt: number;
	members: Map<string, RoomMemberInfo>;
	messages: RoomMessageInfo[];
	seq: number;
}

const mockRooms = new Map<string, MockRoom>();
let mockRoomMsgSeq = 0;

function extractMockMentions(body: string): string[] {
	const found = new Set<string>();
	for (const m of body.matchAll(/(?:^|[\s(])@([a-zA-Z0-9._:@/-]{1,64})/g)) {
		const raw = m[1]?.replace(/[.,!?;:)]+$/, "");
		if (raw) found.add(raw.toLowerCase());
	}
	return [...found];
}

function normalizeMockSlug(raw: string): string {
	const clean = raw
		.trim()
		.replace(/^room:/, "")
		.toLowerCase()
		.replace(/[^a-z0-9_-]+/g, "-")
		.replace(/^-+|-+$/g, "");
	if (!clean) throw badRequest("Invalid room slug.");
	return clean;
}

function defaultMockRoomTitle(slug: string): string {
	return slug
		.split(/[-_]+/)
		.filter(Boolean)
		.map((w) => w.slice(0, 1).toUpperCase() + w.slice(1))
		.join(" ");
}

function enrichMockMember(m: RoomMemberInfo): RoomMemberInfo {
	const a = agentById.get(m.memberId);
	if (!a) return m;
	return {
		...m,
		memberName: a.name,
		harness: a.harness,
		status: a.status,
		machine: a.machine,
		activity: a.activity,
	};
}

function summarizeMockRoom(r: MockRoom): RoomSummary {
	const members = [...r.members.values()].map(enrichMockMember);
	const pinnedCount = r.messages.filter((m) => m.pinned).length;
	const latestMessage = r.messages[r.messages.length - 1] ?? null;
	return {
		slug: r.slug,
		title: r.title,
		goal: r.goal,
		kind: r.kind,
		createdBy: r.createdBy,
		createdByName: r.createdByName,
		archived: r.archived,
		createdAt: r.createdAt,
		updatedAt: r.updatedAt,
		memberCount: members.length,
		messageCount: r.messages.length,
		pinnedCount,
		latestMessage,
		members,
	};
}

function broadcastRoom(ev: ServerEvents["room"]) {
	for (const st of streams.values()) write(st, "room", ev);
}

function resolveMockRoomAgents(spec: string): MockAgent[] {
	const trimmed = spec.trim();
	if (!trimmed) return [];
	if (trimmed.startsWith("select:")) {
		const sel = parseSelector(trimmed.slice(7));
		return agents
			.filter((a) => !a.softArchived && matches(row(a), sel))
			.slice(0, 8);
	}
	const raw = trimmed.startsWith("agent:") ? trimmed.slice(6) : trimmed;
	const byId = agentById.get(raw);
	if (byId) return [byId];
	const lower = raw.toLowerCase();
	const byName = agents.find((a) => a.name.toLowerCase() === lower);
	return byName ? [byName] : [];
}

function seedMockRooms() {
	mockRooms.clear();
	mockRoomMsgSeq = 0;
	const now = Date.now();

	const addRoom = (input: {
		slug: string;
		title: string;
		goal: string | null;
		kind: RoomKind;
		createdAt: number;
		members: { agent?: MockAgent; id: string; name: string; role: RoomRole }[];
		messages: {
			from?: MockAgent;
			fromKind: "agent" | "operator";
			body: string;
			pinned: boolean;
			at: number;
		}[];
	}) => {
		const r: MockRoom = {
			slug: input.slug,
			title: input.title,
			goal: input.goal,
			kind: input.kind,
			createdBy: "operator",
			createdByName: "you",
			archived: false,
			createdAt: input.createdAt,
			updatedAt: input.createdAt,
			members: new Map(),
			messages: [],
			seq: 0,
		};
		for (const m of input.members) {
			r.members.set(m.id, {
				roomSlug: input.slug,
				memberId: m.id,
				memberName: m.name,
				role: m.role,
				joinedAt: input.createdAt,
				lastReadSeq: 0,
				...(m.agent
					? {
							harness: m.agent.harness,
							status: m.agent.status,
							machine: m.agent.machine,
							activity: m.agent.activity,
						}
					: {}),
			});
		}
		for (const msg of input.messages) {
			r.seq += 1;
			mockRoomMsgSeq += 1;
			const rm: RoomMessageInfo = {
				id: `rm_${mockRoomMsgSeq}`,
				roomSlug: input.slug,
				seq: r.seq,
				fromId: msg.from?.id ?? "operator",
				fromName: msg.from?.name ?? "you",
				fromHarness: msg.from?.harness ?? null,
				fromKind: msg.fromKind,
				body: msg.body,
				mentions: extractMockMentions(msg.body),
				replyTo: null,
				pinned: msg.pinned,
				createdAt: msg.at,
			};
			r.messages.push(rm);
			r.updatedAt = msg.at;
		}
		mockRooms.set(r.slug, r);
	};

	addRoom({
		slug: "swarm-auth-migration",
		title: "Auth Migration Swarm",
		goal: "Coordinate JWT refresh mutex, session storage migration, and E2E coverage across auth + billing.",
		kind: "swarm",
		createdAt: now - 1_800_000,
		members: [
			{ id: "operator", name: "you", role: "operator" },
			{
				agent: FIX.auth,
				id: FIX.auth.id,
				name: FIX.auth.name,
				role: "coordinator",
			},
			{
				agent: FIX.codex,
				id: FIX.codex.id,
				name: FIX.codex.name,
				role: "verifier",
			},
			{ agent: FIX.omp, id: FIX.omp.id, name: FIX.omp.name, role: "worker" },
		],
		messages: [
			{
				fromKind: "operator",
				body: "@all Swarm kickoff: serialize token refresh behind Mutex and validate billing webhook idempotency.",
				pinned: true,
				at: now - 1_750_000,
			},
			{
				from: FIX.auth,
				fromKind: "agent",
				body: `Serialized token refresh behind Mutex; 12 unit tests passing. @${FIX.codex.name} please verify PR #1402 edge cases.`,
				pinned: false,
				at: now - 920_000,
			},
			{
				from: FIX.codex,
				fromKind: "agent",
				body: `Brief: Billing webhook idempotency holds under concurrent refresh; handing off main cleanup check to @${FIX.omp.name}.`,
				pinned: true,
				at: now - 420_000,
			},
		],
	});

	addRoom({
		slug: "committee-storage-engine",
		title: "Committee: Storage Engine",
		goal: "Compare SQLite WAL vs append-only JSONL for room persistence, replay, and crash recovery.",
		kind: "committee",
		createdAt: now - 3_600_000,
		members: [
			{ id: "operator", name: "you", role: "operator" },
			{ agent: FIX.auth, id: FIX.auth.id, name: FIX.auth.name, role: "member" },
			{
				agent: FIX.codex,
				id: FIX.codex.id,
				name: FIX.codex.name,
				role: "member",
			},
			{ agent: FIX.omp, id: FIX.omp.id, name: FIX.omp.name, role: "member" },
		],
		messages: [
			{
				fromKind: "operator",
				body: "@all Committee debate started. Topic: SQLite WAL vs append-only JSONL for bus room history. Read-only analysis only.",
				pinned: true,
				at: now - 3_500_000,
			},
			{
				from: FIX.codex,
				fromKind: "agent",
				body: "SQLite WAL provides atomic sequence numbering and indexed sinceSeq queries without scanning entire logs.",
				pinned: false,
				at: now - 2_900_000,
			},
		],
	});

	addRoom({
		slug: "ops-release",
		title: "Ops Release",
		goal: "Track release build budgets, check-dist metrics, and pre-ship smoke checks.",
		kind: "room",
		createdAt: now - 5_400_000,
		members: [
			{ id: "operator", name: "you", role: "operator" },
			{ agent: FIX.auth, id: FIX.auth.id, name: FIX.auth.name, role: "member" },
			{ agent: FIX.omp, id: FIX.omp.id, name: FIX.omp.name, role: "member" },
		],
		messages: [
			{
				from: FIX.omp,
				fromKind: "agent",
				body: "Session routing cleanup verified on main; ready for final smoke check.",
				pinned: false,
				at: now - 4_800_000,
			},
		],
	});
}
seedMockRooms();

export {
	broadcastRoom,
	extractMockMentions,
	mockRooms,
	normalizeMockSlug,
	resolveMockRoomAgents,
	seedMockRooms,
	summarizeMockRoom,
};

export async function handleRoomsRoutes(ctx: {
	req: Request;
	seg: string[];
	q: URLSearchParams;
	GET: boolean;
	POST: boolean;
}): Promise<Response | null> {
	const { req, seg, q, GET, POST } = ctx;
	if (seg[0] === "rooms") {
		if (GET && seg.length === 1) {
			const includeArchived = q.get("archived") === "1";
			const items = [...mockRooms.values()]
				.filter((r) => includeArchived || !r.archived)
				.sort((a, b) => b.updatedAt - a.updatedAt)
				.map(summarizeMockRoom);
			return json({ items });
		}
		if (POST && seg.length === 1) {
			const b = (await jsonBody(req)) as {
				slug?: string;
				title?: string;
				goal?: string | null;
				kind?: RoomKind;
				members?: string[];
			};
			if (!b.slug) throw badRequest("slug: required");
			const slug = normalizeMockSlug(b.slug);
			const now = Date.now();
			const existing = mockRooms.get(slug);
			const created = !existing;
			const room: MockRoom = existing ?? {
				slug,
				title: b.title?.trim() || defaultMockRoomTitle(slug),
				goal: b.goal ?? null,
				kind: b.kind ?? "room",
				createdBy: "operator",
				createdByName: "you",
				archived: false,
				createdAt: now,
				updatedAt: now,
				members: new Map([
					[
						"operator",
						{
							roomSlug: slug,
							memberId: "operator",
							memberName: "you",
							role: "operator",
							joinedAt: now,
							lastReadSeq: 0,
						},
					],
				]),
				messages: [],
				seq: 0,
			};
			if (b.title !== undefined) room.title = b.title.trim() || room.title;
			if (b.goal !== undefined) room.goal = b.goal;
			if (b.kind !== undefined) room.kind = b.kind;
			for (const spec of b.members ?? []) {
				for (const a of resolveMockRoomAgents(spec)) {
					if (!room.members.has(a.id)) {
						room.members.set(a.id, {
							roomSlug: slug,
							memberId: a.id,
							memberName: a.name,
							role: "member",
							joinedAt: now,
							lastReadSeq: 0,
						});
					}
				}
			}
			room.updatedAt = now;
			mockRooms.set(slug, room);
			const summary = summarizeMockRoom(room);
			broadcastRoom({ slug, action: created ? "created" : "updated" });
			return json({ room: summary });
		}
		if (POST && seg.length === 2 && seg[1] === "committee") {
			const b = (await jsonBody(req)) as {
				topic?: string;
				slug?: string;
				title?: string;
				agentIds?: string[];
			};
			const topic = b.topic?.trim();
			if (!topic) throw badRequest("Committee topic is required.");
			const chosen: MockAgent[] = [];
			const seen = new Set<string>();
			if (b.agentIds?.length) {
				for (const spec of b.agentIds) {
					for (const a of resolveMockRoomAgents(spec)) {
						if (!seen.has(a.id)) {
							seen.add(a.id);
							chosen.push(a);
						}
					}
				}
			} else {
				const live = [
					FIX.auth,
					FIX.codex,
					FIX.omp,
					...agents.filter((a) => !a.softArchived && a.status !== "offline"),
				];
				const harnesses = new Set<string>();
				for (const a of live) {
					if (!harnesses.has(a.harness) && !seen.has(a.id)) {
						harnesses.add(a.harness);
						seen.add(a.id);
						chosen.push(a);
						if (chosen.length >= 3) break;
					}
				}
			}
			const now = Date.now();
			const slug = b.slug
				? normalizeMockSlug(b.slug)
				: `committee-${normalizeMockSlug(topic.slice(0, 28))}-${(now % 10000).toString(16)}`;
			const title = b.title?.trim() || `Committee: ${topic.slice(0, 64)}`;
			const room: MockRoom = {
				slug,
				title,
				goal: topic,
				kind: "committee",
				createdBy: "operator",
				createdByName: "you",
				archived: false,
				createdAt: now,
				updatedAt: now,
				members: new Map([
					[
						"operator",
						{
							roomSlug: slug,
							memberId: "operator",
							memberName: "you",
							role: "operator",
							joinedAt: now,
							lastReadSeq: 0,
						},
					],
					...chosen.map((a): [string, RoomMemberInfo] => [
						a.id,
						{
							roomSlug: slug,
							memberId: a.id,
							memberName: a.name,
							role: "member",
							joinedAt: now,
							lastReadSeq: 0,
						},
					]),
				]),
				messages: [],
				seq: 1,
			};
			mockRoomMsgSeq += 1;
			const panel = chosen.map((a) => `@${a.name} (${a.harness})`).join(", ");
			const opening = `@all Committee debate started.\nTopic: ${topic}\nPanel: ${panel}\n\nRules: Read-only analysis only (do not edit files).`;
			const roomMessage: RoomMessageInfo = {
				id: `rm_${mockRoomMsgSeq}`,
				roomSlug: slug,
				seq: 1,
				fromId: "operator",
				fromName: "you",
				fromHarness: null,
				fromKind: "operator",
				body: opening,
				mentions: extractMockMentions(opening),
				replyTo: null,
				pinned: true,
				createdAt: now,
			};
			room.messages.push(roomMessage);
			mockRooms.set(slug, room);
			broadcastRoom({
				slug,
				action: "created",
				message: roomMessage,
				seq: 1,
			});
			return json({
				room: summarizeMockRoom(room),
				roomMessage,
				receipts: [] as Receipt[],
			});
		}
		if (POST && seg.length === 2 && seg[1] === "advisor") {
			const b = (await jsonBody(req)) as {
				question?: string;
				targetAgentId?: string;
				advisorId?: string;
				slug?: string;
				title?: string;
			};
			const question = b.question?.trim();
			if (!question) throw badRequest("Advisor question is required.");
			const target = b.targetAgentId
				? (resolveMockRoomAgents(b.targetAgentId)[0] ?? null)
				: null;
			let advisor = b.advisorId
				? (resolveMockRoomAgents(b.advisorId)[0] ?? null)
				: null;
			if (!advisor) {
				const candidates = [
					FIX.codex,
					FIX.auth,
					FIX.omp,
					...agents.filter((a) => !a.softArchived && a.status !== "offline"),
				].filter((a) => a.id !== target?.id);
				advisor =
					candidates.find((a) => !target || a.harness !== target.harness) ??
					candidates[0] ??
					FIX.codex;
			}
			const now = Date.now();
			const slug = b.slug
				? normalizeMockSlug(b.slug)
				: `advisor-${normalizeMockSlug(question.slice(0, 28))}-${(now % 10000).toString(16)}`;
			const title = b.title?.trim() || `Advisor: ${question.slice(0, 64)}`;
			const members = new Map<string, RoomMemberInfo>([
				[
					"operator",
					{
						roomSlug: slug,
						memberId: "operator",
						memberName: "you",
						role: "operator",
						joinedAt: now,
						lastReadSeq: 0,
					},
				],
				[
					advisor.id,
					{
						roomSlug: slug,
						memberId: advisor.id,
						memberName: advisor.name,
						role: "verifier",
						joinedAt: now,
						lastReadSeq: 0,
					},
				],
			]);
			if (target && target.id !== advisor.id) {
				members.set(target.id, {
					roomSlug: slug,
					memberId: target.id,
					memberName: target.name,
					role: "member",
					joinedAt: now,
					lastReadSeq: 0,
				});
			}
			mockRoomMsgSeq += 1;
			const targetLine = target
				? `\nSubject session: agent:${target.name} (${target.harness}).`
				: "";
			const body = `@${advisor.name} Read-only second opinion requested.\nQuestion: ${question}${targetLine}\n\nProvide a concise critique, edge cases, and recommendation in room:${slug}. Do not modify files.`;
			const roomMessage: RoomMessageInfo = {
				id: `rm_${mockRoomMsgSeq}`,
				roomSlug: slug,
				seq: 1,
				fromId: "operator",
				fromName: "you",
				fromHarness: null,
				fromKind: "operator",
				body,
				mentions: extractMockMentions(body),
				replyTo: null,
				pinned: true,
				createdAt: now,
			};
			const room: MockRoom = {
				slug,
				title,
				goal: question,
				kind: "committee",
				createdBy: "operator",
				createdByName: "you",
				archived: false,
				createdAt: now,
				updatedAt: now,
				members,
				messages: [roomMessage],
				seq: 1,
			};
			mockRooms.set(slug, room);
			broadcastRoom({
				slug,
				action: "created",
				message: roomMessage,
				seq: 1,
			});
			return json({
				room: summarizeMockRoom(room),
				roomMessage,
				receipts: [] as Receipt[],
			});
		}
		const rawSlug = seg[1];
		if (!rawSlug) throw notFound("room slug required");
		const slug = normalizeMockSlug(rawSlug);
		if (GET && seg.length === 2) {
			const room = mockRooms.get(slug);
			if (!room) throw notFound(`No room "room:${slug}".`);
			const sinceSeq = q.get("sinceSeq") ? Number(q.get("sinceSeq")) : 0;
			const limit = intParam(q, "limit", 100, 500);
			const msgs = room.messages.filter((m) => m.seq > sinceSeq).slice(-limit);
			const detail: RoomDetail = {
				room: summarizeMockRoom(room),
				messages: msgs,
				pinned: room.messages.filter((m) => m.pinned),
			};
			return json(detail);
		}
		if (POST && seg.length === 3 && seg[2] === "messages") {
			const b = (await jsonBody(req)) as {
				body?: string;
				title?: string;
				goal?: string | null;
				kind?: RoomKind;
				members?: string[];
				priority?: Priority;
				pinned?: boolean;
				replyTo?: string | null;
			};
			const body = b.body?.trim();
			if (!body) throw badRequest("body: required");
			const now = Date.now();
			let room = mockRooms.get(slug);
			if (!room) {
				room = {
					slug,
					title: b.title?.trim() || defaultMockRoomTitle(slug),
					goal: b.goal ?? null,
					kind: b.kind ?? "room",
					createdBy: "operator",
					createdByName: "you",
					archived: false,
					createdAt: now,
					updatedAt: now,
					members: new Map([
						[
							"operator",
							{
								roomSlug: slug,
								memberId: "operator",
								memberName: "you",
								role: "operator",
								joinedAt: now,
								lastReadSeq: 0,
							},
						],
					]),
					messages: [],
					seq: 0,
				};
				mockRooms.set(slug, room);
			}
			room.seq += 1;
			mockRoomMsgSeq += 1;
			const roomMessage: RoomMessageInfo = {
				id: `rm_${mockRoomMsgSeq}`,
				roomSlug: slug,
				seq: room.seq,
				fromId: "operator",
				fromName: "you",
				fromHarness: null,
				fromKind: "operator",
				body,
				mentions: extractMockMentions(body),
				replyTo: b.replyTo ?? null,
				pinned: Boolean(b.pinned),
				createdAt: now,
			};
			room.messages.push(roomMessage);
			room.updatedAt = now;
			const message: Message = {
				id: `m_${mockRoomMsgSeq}`,
				threadId: `room:${slug}`,
				fromId: "operator",
				fromName: "you",
				to: `room:${slug}`,
				body,
				priority: b.priority ?? "normal",
				replyTo: b.replyTo ?? null,
				expectReply: false,
				createdAt: now,
			};
			broadcastRoom({
				slug,
				action: "message",
				message: roomMessage,
				seq: room.seq,
			});
			return json({ message, roomMessage, receipts: [] as Receipt[] });
		}
		if (POST && seg.length === 3 && seg[2] === "members") {
			const room = mockRooms.get(slug);
			if (!room) throw notFound(`No room "room:${slug}".`);
			const b = (await jsonBody(req)) as {
				member?: string;
				role?: RoomRole;
			};
			if (!b.member?.trim()) throw badRequest("member: required");
			const found = resolveMockRoomAgents(b.member);
			if (found.length === 0) throw notFound(`No agent matched "${b.member}".`);
			const now = Date.now();
			for (const a of found) {
				room.members.set(a.id, {
					roomSlug: slug,
					memberId: a.id,
					memberName: a.name,
					role: b.role ?? "member",
					joinedAt: now,
					lastReadSeq: 0,
				});
			}
			room.updatedAt = now;
			broadcastRoom({ slug, action: "member" });
			return json({ room: summarizeMockRoom(room) });
		}
		if (req.method === "DELETE" && seg.length === 4 && seg[2] === "members") {
			const room = mockRooms.get(slug);
			if (!room) throw notFound(`No room "room:${slug}".`);
			const memberId = seg[3]!;
			room.members.delete(memberId);
			room.updatedAt = Date.now();
			broadcastRoom({ slug, action: "member" });
			return json({ room: summarizeMockRoom(room) });
		}
		if (POST && seg.length === 5 && seg[2] === "messages" && seg[4] === "pin") {
			const room = mockRooms.get(slug);
			if (!room) throw notFound(`No room "room:${slug}".`);
			const msgId = seg[3]!;
			const msg = room.messages.find((m) => m.id === msgId);
			if (!msg) throw notFound(`No message "${msgId}".`);
			const b = (await jsonBody(req).catch(() => ({}))) as {
				pinned?: boolean;
			};
			msg.pinned = b.pinned !== undefined ? Boolean(b.pinned) : !msg.pinned;
			room.updatedAt = Date.now();
			broadcastRoom({ slug, action: "updated", message: msg, seq: msg.seq });
			return json({ roomMessage: msg });
		}
		if (POST && seg.length === 3 && seg[2] === "archive") {
			const room = mockRooms.get(slug);
			if (!room) throw notFound(`No room "room:${slug}".`);
			const b = (await jsonBody(req).catch(() => ({}))) as {
				archived?: boolean;
			};
			room.archived = b.archived !== undefined ? Boolean(b.archived) : true;
			room.updatedAt = Date.now();
			broadcastRoom({ slug, action: "archived" });
			return json({ room: summarizeMockRoom(room) });
		}
	}
	return null;
}
