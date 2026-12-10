import type { Hono } from "hono";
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
import { extractMentions } from "../../src/service/rooms.ts";
import type { Message } from "../../src/types.ts";
import { agentById, agents, FIX, type MockAgent } from "./data.ts";
import { badRequest, intParam, jsonBody, notFound } from "./http.ts";
import { broadcastEvent } from "./sse.ts";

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

function normalizeSlug(raw: string): string {
	const clean = raw
		.trim()
		.replace(/^room:/, "")
		.toLowerCase()
		.replace(/[^a-z0-9_-]+/g, "-")
		.replace(/^-+|-+$/g, "");
	if (!clean) throw badRequest("Invalid room slug.");
	return clean;
}

const defaultTitle = (slug: string) =>
	slug
		.split(/[-_]+/)
		.filter(Boolean)
		.map((w) => w.slice(0, 1).toUpperCase() + w.slice(1))
		.join(" ");

function memberEntry(
	roomSlug: string,
	id: string,
	name: string,
	role: RoomRole,
	joinedAt: number,
	agent?: MockAgent,
): RoomMemberInfo {
	return {
		roomSlug,
		memberId: id,
		memberName: name,
		role,
		joinedAt,
		lastReadSeq: 0,
		...(agent
			? {
					harness: agent.harness,
					status: agent.status,
					machine: agent.machine,
					activity: agent.activity,
				}
			: {}),
	};
}

function enrichMember(m: RoomMemberInfo): RoomMemberInfo {
	const a = agentById.get(m.memberId);
	return a
		? {
				...m,
				memberName: a.name,
				harness: a.harness,
				status: a.status,
				machine: a.machine,
				activity: a.activity,
			}
		: m;
}

function summarizeRoom(r: MockRoom): RoomSummary {
	const members = [...r.members.values()].map(enrichMember);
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
		pinnedCount: r.messages.filter((m) => m.pinned).length,
		latestMessage: r.messages.at(-1) ?? null,
		members,
	};
}

const broadcastRoom = (ev: ServerEvents["room"]) => broadcastEvent("room", ev);

function makeRoom(
	slug: string,
	opts: {
		title?: string;
		goal?: string | null;
		kind?: RoomKind;
		now?: number;
	} = {},
): MockRoom {
	const now = opts.now ?? Date.now();
	return {
		slug,
		title: opts.title?.trim() || defaultTitle(slug),
		goal: opts.goal ?? null,
		kind: opts.kind ?? "room",
		createdBy: "operator",
		createdByName: "you",
		archived: false,
		createdAt: now,
		updatedAt: now,
		members: new Map([
			["operator", memberEntry(slug, "operator", "you", "operator", now)],
		]),
		messages: [],
		seq: 0,
	};
}

function pushRoomMessage(
	room: MockRoom,
	body: string,
	opts: {
		from?: MockAgent;
		fromKind?: "agent" | "operator";
		pinned?: boolean;
		replyTo?: string | null;
		at?: number;
	} = {},
): RoomMessageInfo {
	room.seq += 1;
	mockRoomMsgSeq += 1;
	const at = opts.at ?? Date.now();
	const rm: RoomMessageInfo = {
		id: `rm_${mockRoomMsgSeq}`,
		roomSlug: room.slug,
		seq: room.seq,
		fromId: opts.from?.id ?? "operator",
		fromName: opts.from?.name ?? "you",
		fromHarness: opts.from?.harness ?? null,
		fromKind: opts.fromKind ?? "operator",
		body,
		mentions: extractMentions(body),
		replyTo: opts.replyTo ?? null,
		pinned: Boolean(opts.pinned),
		createdAt: at,
	};
	room.messages.push(rm);
	room.updatedAt = at;
	return rm;
}

function resolveRoomAgents(spec: string): MockAgent[] {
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

export function seedMockRooms() {
	mockRooms.clear();
	mockRoomMsgSeq = 0;
	const now = Date.now();
	const addSeed = (
		slug: string,
		title: string,
		goal: string,
		kind: RoomKind,
		createdAt: number,
		members: Array<[MockAgent, RoomRole]>,
		messages: Array<{
			from?: MockAgent;
			body: string;
			pinned?: boolean;
			at: number;
		}>,
	) => {
		const r = makeRoom(slug, { title, goal, kind, now: createdAt });
		for (const [agent, role] of members)
			r.members.set(
				agent.id,
				memberEntry(slug, agent.id, agent.name, role, createdAt, agent),
			);
		for (const m of messages)
			pushRoomMessage(r, m.body, {
				from: m.from,
				fromKind: m.from ? "agent" : "operator",
				pinned: m.pinned,
				at: m.at,
			});
		mockRooms.set(slug, r);
	};

	addSeed(
		"swarm-auth-migration",
		"Auth Migration Swarm",
		"Coordinate JWT refresh mutex, session storage migration, and E2E coverage across auth + billing.",
		"swarm",
		now - 1_800_000,
		[
			[FIX.auth, "coordinator"],
			[FIX.codex, "verifier"],
			[FIX.omp, "worker"],
		],
		[
			{
				body: "@all Swarm kickoff: serialize token refresh behind Mutex and validate billing webhook idempotency.",
				pinned: true,
				at: now - 1_750_000,
			},
			{
				from: FIX.auth,
				body: `Serialized token refresh behind Mutex; 12 unit tests passing. @${FIX.codex.name} please verify PR #1402 edge cases.`,
				at: now - 920_000,
			},
			{
				from: FIX.codex,
				body: `Brief: Billing webhook idempotency holds under concurrent refresh; handing off main cleanup check to @${FIX.omp.name}.`,
				pinned: true,
				at: now - 420_000,
			},
		],
	);
	addSeed(
		"committee-storage-engine",
		"Committee: Storage Engine",
		"Compare SQLite WAL vs append-only JSONL for room persistence, replay, and crash recovery.",
		"committee",
		now - 3_600_000,
		[
			[FIX.auth, "member"],
			[FIX.codex, "member"],
			[FIX.omp, "member"],
		],
		[
			{
				body: "@all Committee debate started. Topic: SQLite WAL vs append-only JSONL for bus room history. Read-only analysis only.",
				pinned: true,
				at: now - 3_500_000,
			},
			{
				from: FIX.codex,
				body: "SQLite WAL provides atomic sequence numbering and indexed sinceSeq queries without scanning entire logs.",
				at: now - 2_900_000,
			},
		],
	);
	addSeed(
		"ops-release",
		"Ops Release",
		"Track release build budgets, check-dist metrics, and pre-ship smoke checks.",
		"room",
		now - 5_400_000,
		[
			[FIX.auth, "member"],
			[FIX.omp, "member"],
		],
		[
			{
				from: FIX.omp,
				body: "Session routing cleanup verified on main; ready for final smoke check.",
				at: now - 4_800_000,
			},
		],
	);
}
seedMockRooms();

export function mountRoomsRoutes(app: Hono) {
	const roomOr404 = (rawSlug: string) => {
		const slug = normalizeSlug(rawSlug);
		const room = mockRooms.get(slug);
		if (!room) throw notFound(`No room "room:${slug}".`);
		return room;
	};

	app.get("/rooms", (c) => {
		const includeArchived = c.req.query("archived") === "1";
		const items = [...mockRooms.values()]
			.filter((r) => includeArchived || !r.archived)
			.sort((a, b) => b.updatedAt - a.updatedAt)
			.map(summarizeRoom);
		return c.json({ items });
	});

	app.post("/rooms", async (c) => {
		const b = (await jsonBody(c.req.raw)) as {
			slug?: string;
			title?: string;
			goal?: string | null;
			kind?: RoomKind;
			members?: string[];
		};
		if (!b.slug) throw badRequest("slug: required");
		const slug = normalizeSlug(b.slug);
		const now = Date.now();
		const existing = mockRooms.get(slug);
		const room =
			existing ??
			makeRoom(slug, { title: b.title, goal: b.goal, kind: b.kind, now });
		if (b.title !== undefined) room.title = b.title.trim() || room.title;
		if (b.goal !== undefined) room.goal = b.goal;
		if (b.kind !== undefined) room.kind = b.kind;
		for (const spec of b.members ?? []) {
			for (const a of resolveRoomAgents(spec)) {
				if (!room.members.has(a.id))
					room.members.set(
						a.id,
						memberEntry(slug, a.id, a.name, "member", now),
					);
			}
		}
		room.updatedAt = now;
		mockRooms.set(slug, room);
		broadcastRoom({ slug, action: existing ? "updated" : "created" });
		return c.json({ room: summarizeRoom(room) });
	});

	app.post("/rooms/committee", async (c) => {
		const b = (await jsonBody(c.req.raw)) as {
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
			for (const spec of b.agentIds)
				for (const a of resolveRoomAgents(spec))
					if (!seen.has(a.id)) {
						seen.add(a.id);
						chosen.push(a);
					}
		} else {
			const harnesses = new Set<string>();
			for (const a of [
				FIX.auth,
				FIX.codex,
				FIX.omp,
				...agents.filter((x) => !x.softArchived && x.status !== "offline"),
			]) {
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
			? normalizeSlug(b.slug)
			: `committee-${normalizeSlug(topic.slice(0, 28))}-${(now % 10000).toString(16)}`;
		const room = makeRoom(slug, {
			title: b.title?.trim() || `Committee: ${topic.slice(0, 64)}`,
			goal: topic,
			kind: "committee",
			now,
		});
		for (const a of chosen)
			room.members.set(a.id, memberEntry(slug, a.id, a.name, "member", now));
		const panel = chosen.map((a) => `@${a.name} (${a.harness})`).join(", ");
		const opening = `@all Committee debate started.\nTopic: ${topic}\nPanel: ${panel}\n\nRules: Read-only analysis only (do not edit files).`;
		const roomMessage = pushRoomMessage(room, opening, {
			pinned: true,
			at: now,
		});
		mockRooms.set(slug, room);
		broadcastRoom({ slug, action: "created", message: roomMessage, seq: 1 });
		return c.json({
			room: summarizeRoom(room),
			roomMessage,
			receipts: [] as Receipt[],
		});
	});

	app.post("/rooms/advisor", async (c) => {
		const b = (await jsonBody(c.req.raw)) as {
			question?: string;
			targetAgentId?: string;
			advisorId?: string;
			slug?: string;
			title?: string;
		};
		const question = b.question?.trim();
		if (!question) throw badRequest("Advisor question is required.");
		const target = b.targetAgentId
			? (resolveRoomAgents(b.targetAgentId)[0] ?? null)
			: null;
		let advisor = b.advisorId
			? (resolveRoomAgents(b.advisorId)[0] ?? null)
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
			? normalizeSlug(b.slug)
			: `advisor-${normalizeSlug(question.slice(0, 28))}-${(now % 10000).toString(16)}`;
		const room = makeRoom(slug, {
			title: b.title?.trim() || `Advisor: ${question.slice(0, 64)}`,
			goal: question,
			kind: "committee",
			now,
		});
		room.members.set(
			advisor.id,
			memberEntry(slug, advisor.id, advisor.name, "verifier", now),
		);
		if (target && target.id !== advisor.id)
			room.members.set(
				target.id,
				memberEntry(slug, target.id, target.name, "member", now),
			);
		const targetLine = target
			? `\nSubject session: agent:${target.name} (${target.harness}).`
			: "";
		const body = `@${advisor.name} Read-only second opinion requested.\nQuestion: ${question}${targetLine}\n\nProvide a concise critique, edge cases, and recommendation in room:${slug}. Do not modify files.`;
		const roomMessage = pushRoomMessage(room, body, { pinned: true, at: now });
		mockRooms.set(slug, room);
		broadcastRoom({ slug, action: "created", message: roomMessage, seq: 1 });
		return c.json({
			room: summarizeRoom(room),
			roomMessage,
			receipts: [] as Receipt[],
		});
	});

	app.get("/rooms/:slug", (c) => {
		const room = roomOr404(c.req.param("slug"));
		const q = new URL(c.req.url).searchParams;
		const sinceSeq = q.get("sinceSeq") ? Number(q.get("sinceSeq")) : 0;
		const limit = intParam(q, "limit", 100, 500);
		const detail: RoomDetail = {
			room: summarizeRoom(room),
			messages: room.messages.filter((m) => m.seq > sinceSeq).slice(-limit),
			pinned: room.messages.filter((m) => m.pinned),
		};
		return c.json(detail);
	});

	app.post("/rooms/:slug/messages", async (c) => {
		const slug = normalizeSlug(c.req.param("slug"));
		const b = (await jsonBody(c.req.raw)) as {
			body?: string;
			title?: string;
			goal?: string | null;
			kind?: RoomKind;
			priority?: Priority;
			pinned?: boolean;
			replyTo?: string | null;
		};
		const body = b.body?.trim();
		if (!body) throw badRequest("body: required");
		const now = Date.now();
		let room = mockRooms.get(slug);
		if (!room) {
			room = makeRoom(slug, {
				title: b.title,
				goal: b.goal,
				kind: b.kind,
				now,
			});
			mockRooms.set(slug, room);
		}
		const roomMessage = pushRoomMessage(room, body, {
			pinned: b.pinned,
			replyTo: b.replyTo,
			at: now,
		});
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
		return c.json({ message, roomMessage, receipts: [] as Receipt[] });
	});

	app.post("/rooms/:slug/members", async (c) => {
		const room = roomOr404(c.req.param("slug"));
		const b = (await jsonBody(c.req.raw)) as {
			member?: string;
			role?: RoomRole;
		};
		if (!b.member?.trim()) throw badRequest("member: required");
		const found = resolveRoomAgents(b.member);
		if (found.length === 0) throw notFound(`No agent matched "${b.member}".`);
		const now = Date.now();
		for (const a of found)
			room.members.set(
				a.id,
				memberEntry(room.slug, a.id, a.name, b.role ?? "member", now),
			);
		room.updatedAt = now;
		broadcastRoom({ slug: room.slug, action: "member" });
		return c.json({ room: summarizeRoom(room) });
	});

	app.delete("/rooms/:slug/members/:memberId", (c) => {
		const room = roomOr404(c.req.param("slug"));
		room.members.delete(c.req.param("memberId"));
		room.updatedAt = Date.now();
		broadcastRoom({ slug: room.slug, action: "member" });
		return c.json({ room: summarizeRoom(room) });
	});

	app.post("/rooms/:slug/messages/:msgId/pin", async (c) => {
		const room = roomOr404(c.req.param("slug"));
		const msgId = c.req.param("msgId");
		const msg = room.messages.find((m) => m.id === msgId);
		if (!msg) throw notFound(`No message "${msgId}".`);
		const b = (await jsonBody(c.req.raw).catch(() => ({}))) as {
			pinned?: boolean;
		};
		msg.pinned = b.pinned !== undefined ? Boolean(b.pinned) : !msg.pinned;
		room.updatedAt = Date.now();
		broadcastRoom({
			slug: room.slug,
			action: "updated",
			message: msg,
			seq: msg.seq,
		});
		return c.json({ roomMessage: msg });
	});

	app.post("/rooms/:slug/archive", async (c) => {
		const room = roomOr404(c.req.param("slug"));
		const b = (await jsonBody(c.req.raw).catch(() => ({}))) as {
			archived?: boolean;
		};
		room.archived = b.archived !== undefined ? Boolean(b.archived) : true;
		room.updatedAt = Date.now();
		broadcastRoom({ slug: room.slug, action: "archived" });
		return c.json({ room: summarizeRoom(room) });
	});
}
