import type { Hono } from "hono";
import type * as W from "../../src/http/wire.ts";
import { matches, parseSelector } from "../../src/selector.ts";
import { extractMentions } from "../../src/service/rooms.ts";
import type { Message } from "../../src/types.ts";
import { agentById, agents, FIX, type MockAgent } from "./data.ts";
import { badRequest, intParam, jsonBody, notFound, optBody } from "./http.ts";
import { broadcastEvent } from "./sse.ts";

let rowFn: (a: MockAgent) => W.AgentRow = () => {
	throw new Error("rooms row helper not wired");
};
export const setRoomsRowHelper = (fn: (a: MockAgent) => W.AgentRow) => {
	rowFn = fn;
};

interface MockRoom {
	slug: string;
	title: string;
	goal: string | null;
	kind: W.RoomKind;
	createdBy: string;
	createdByName: string;
	archived: boolean;
	createdAt: number;
	updatedAt: number;
	members: Map<string, W.RoomMemberInfo>;
	messages: W.RoomMessageInfo[];
	seq: number;
}
const mockRooms = new Map<string, MockRoom>();
let mockRoomMsgSeq = 0;

function normalizeSlug(raw: string) {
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
	memberId: string,
	memberName: string,
	role: W.RoomRole,
	joinedAt: number,
	agent?: MockAgent,
): W.RoomMemberInfo {
	return {
		roomSlug,
		memberId,
		memberName,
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

function summarizeRoom(r: MockRoom): W.RoomSummary {
	const members = [...r.members.values()].map((m) => {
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
	});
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
const broadcastRoom = (ev: W.ServerEvents["room"]) =>
	broadcastEvent("room", ev);

function makeRoom(
	slug: string,
	opts: {
		title?: string;
		goal?: string | null;
		kind?: W.RoomKind;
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
		pinned?: boolean;
		replyTo?: string | null;
		at?: number;
	} = {},
): W.RoomMessageInfo {
	room.seq += 1;
	mockRoomMsgSeq += 1;
	const at = opts.at ?? Date.now();
	const rm: W.RoomMessageInfo = {
		id: `rm_${mockRoomMsgSeq}`,
		roomSlug: room.slug,
		seq: room.seq,
		fromId: opts.from?.id ?? "operator",
		fromName: opts.from?.name ?? "you",
		fromHarness: opts.from?.harness ?? null,
		fromKind: opts.from ? "agent" : "operator",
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
			.filter((a) => !a.softArchived && matches(rowFn(a), sel))
			.slice(0, 8);
	}
	const raw = trimmed.startsWith("agent:") ? trimmed.slice(6) : trimmed;
	const byId =
		agentById.get(raw) ??
		agents.find((a) => a.name.toLowerCase() === raw.toLowerCase());
	return byId ? [byId] : [];
}

export function seedMockRooms() {
	mockRooms.clear();
	mockRoomMsgSeq = 0;
	const now = Date.now();
	const seeds: [
		string,
		string,
		string,
		W.RoomKind,
		number,
		[MockAgent, W.RoomRole][],
		[MockAgent | undefined, string, number, boolean?][],
	][] = [
		[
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
				[
					undefined,
					"@all Swarm kickoff: serialize token refresh behind Mutex and validate billing webhook idempotency.",
					now - 1_750_000,
					true,
				],
				[
					FIX.auth,
					`Serialized token refresh behind Mutex; 12 unit tests passing. @${FIX.codex.name} please verify PR #1402 edge cases.`,
					now - 920_000,
				],
				[
					FIX.codex,
					`Brief: Billing webhook idempotency holds under concurrent refresh; handing off main cleanup check to @${FIX.omp.name}.`,
					now - 420_000,
					true,
				],
			],
		],
		[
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
				[
					undefined,
					"@all Committee debate started. Topic: SQLite WAL vs append-only JSONL for bus room history. Read-only analysis only.",
					now - 3_500_000,
					true,
				],
				[
					FIX.codex,
					"SQLite WAL provides atomic sequence numbering and indexed sinceSeq queries without scanning entire logs.",
					now - 2_900_000,
				],
			],
		],
		[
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
				[
					FIX.omp,
					"Session routing cleanup verified on main; ready for final smoke check.",
					now - 4_800_000,
				],
			],
		],
	];
	for (const [slug, title, goal, kind, createdAt, members, messages] of seeds) {
		const r = makeRoom(slug, { title, goal, kind, now: createdAt });
		for (const [a, role] of members)
			r.members.set(a.id, memberEntry(slug, a.id, a.name, role, createdAt, a));
		for (const [from, body, at, pinned] of messages)
			pushRoomMessage(r, body, { from, pinned, at });
		mockRooms.set(slug, r);
	}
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
		const inc = c.req.query("archived") === "1";
		return c.json({
			items: [...mockRooms.values()]
				.filter((r) => inc || !r.archived)
				.sort((a, b) => b.updatedAt - a.updatedAt)
				.map(summarizeRoom),
		});
	});

	app.post("/rooms", async (c) => {
		const b = (await jsonBody(c.req.raw)) as {
			slug?: string;
			title?: string;
			goal?: string | null;
			kind?: W.RoomKind;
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
		for (const spec of b.members ?? [])
			for (const a of resolveRoomAgents(spec))
				if (!room.members.has(a.id))
					room.members.set(
						a.id,
						memberEntry(slug, a.id, a.name, "member", now),
					);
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
		const roomMessage = pushRoomMessage(
			room,
			`@all Committee debate started.\nTopic: ${topic}\nPanel: ${panel}\n\nRules: Read-only analysis only (do not edit files).`,
			{ pinned: true, at: now },
		);
		mockRooms.set(slug, room);
		broadcastRoom({ slug, action: "created", message: roomMessage, seq: 1 });
		return c.json({
			room: summarizeRoom(room),
			roomMessage,
			receipts: [] as W.Receipt[],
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
		const roomMessage = pushRoomMessage(
			room,
			`@${advisor.name} Read-only second opinion requested.\nQuestion: ${question}${targetLine}\n\nProvide a concise critique, edge cases, and recommendation in room:${slug}. Do not modify files.`,
			{ pinned: true, at: now },
		);
		mockRooms.set(slug, room);
		broadcastRoom({ slug, action: "created", message: roomMessage, seq: 1 });
		return c.json({
			room: summarizeRoom(room),
			roomMessage,
			receipts: [] as W.Receipt[],
		});
	});

	app.get("/rooms/:slug", (c) => {
		const room = roomOr404(c.req.param("slug"));
		const sinceSeq = Number(c.req.query("sinceSeq") ?? 0) || 0;
		const limit = intParam(c, "limit", 100, 500);
		return c.json({
			room: summarizeRoom(room),
			messages: room.messages.filter((m) => m.seq > sinceSeq).slice(-limit),
			pinned: room.messages.filter((m) => m.pinned),
		} satisfies W.RoomDetail);
	});

	app.post("/rooms/:slug/messages", async (c) => {
		const slug = normalizeSlug(c.req.param("slug"));
		const b = (await jsonBody(c.req.raw)) as {
			body?: string;
			title?: string;
			goal?: string | null;
			kind?: W.RoomKind;
			priority?: W.Priority;
			pinned?: boolean;
			replyTo?: string | null;
		};
		const body = b.body?.trim();
		if (!body) throw badRequest("body: required");
		const now = Date.now();
		const room =
			mockRooms.get(slug) ??
			makeRoom(slug, { title: b.title, goal: b.goal, kind: b.kind, now });
		mockRooms.set(slug, room);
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
		return c.json({ message, roomMessage, receipts: [] as W.Receipt[] });
	});

	app.post("/rooms/:slug/members", async (c) => {
		const room = roomOr404(c.req.param("slug"));
		const b = (await jsonBody(c.req.raw)) as {
			member?: string;
			role?: W.RoomRole;
		};
		if (!b.member?.trim()) throw badRequest("member: required");
		const found = resolveRoomAgents(b.member);
		if (!found.length) throw notFound(`No agent matched "${b.member}".`);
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
		const msg = room.messages.find((m) => m.id === c.req.param("msgId"));
		if (!msg) throw notFound(`No message "${c.req.param("msgId")}".`);
		const b = await optBody(c.req.raw);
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
		const b = await optBody(c.req.raw);
		room.archived = b.archived !== undefined ? Boolean(b.archived) : true;
		room.updatedAt = Date.now();
		broadcastRoom({ slug: room.slug, action: "archived" });
		return c.json({ room: summarizeRoom(room) });
	});
}
