import type { Hono } from "hono";
import type * as W from "../../src/http/wire.ts";
import { matches, parseSelector } from "../../src/selector.ts";
import { extractMentions } from "../../src/service/rooms.ts";
import type { Message } from "../../src/types.ts";
import { agentById, agents, FIX, type MockAgent } from "./data.ts";
import {
	badRequest,
	intParam,
	jsonBody,
	notFound,
	optBody,
	param,
} from "./http.ts";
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

const memberEntry = (
	slug: string,
	id: string,
	name: string,
	role: W.RoomRole,
	joinedAt: number,
	a?: MockAgent,
): W.RoomMemberInfo => ({
	roomSlug: slug,
	memberId: id,
	memberName: name,
	role,
	joinedAt,
	lastReadSeq: 0,
	...(a
		? {
				harness: a.harness,
				status: a.status,
				machine: a.machine,
				activity: a.activity,
			}
		: {}),
});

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

function pushMsg(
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
	const t = spec.trim();
	if (!t) return [];
	if (t.startsWith("select:")) {
		const sel = parseSelector(t.slice(7));
		return agents
			.filter((a) => !a.softArchived && matches(rowFn(a), sel))
			.slice(0, 8);
	}
	const raw = t.startsWith("agent:") ? t.slice(6) : t;
	const hit =
		agentById.get(raw) ??
		agents.find((a) => a.name.toLowerCase() === raw.toLowerCase());
	return hit ? [hit] : [];
}

export function seedMockRooms() {
	mockRooms.clear();
	mockRoomMsgSeq = 0;
	const now = Date.now();
	const refs = { auth: FIX.auth, codex: FIX.codex, omp: FIX.omp } as const;
	type K = keyof typeof refs;
	const seeds = JSON.parse(
		`[["swarm-auth-migration","Auth Migration Swarm","Coordinate JWT refresh mutex, session storage migration, and E2E coverage across auth + billing.","swarm",1800000,[["auth","coordinator"],["codex","verifier"],["omp","worker"]],[[null,"@all Swarm kickoff: serialize token refresh behind Mutex and validate billing webhook idempotency.",1750000,true],["auth","Serialized token refresh behind Mutex; 12 unit tests passing. @${FIX.codex.name} please verify PR #1402 edge cases.",920000],["codex","Brief: Billing webhook idempotency holds under concurrent refresh; handing off main cleanup check to @${FIX.omp.name}.",420000,true]]],["committee-storage-engine","Committee: Storage Engine","Compare SQLite WAL vs append-only JSONL for room persistence, replay, and crash recovery.","committee",3600000,[["auth","member"],["codex","member"],["omp","member"]],[[null,"@all Committee debate started. Topic: SQLite WAL vs append-only JSONL for bus room history. Read-only analysis only.",3500000,true],["codex","SQLite WAL provides atomic sequence numbering and indexed sinceSeq queries without scanning entire logs.",2900000]]],["ops-release","Ops Release","Track release build budgets, check-dist metrics, and pre-ship smoke checks.","room",5400000,[["auth","member"],["omp","member"]],[["omp","Session routing cleanup verified on main; ready for final smoke check.",4800000]]]]`,
	) as [
		string,
		string,
		string,
		W.RoomKind,
		number,
		[K, W.RoomRole][],
		[K | null, string, number, boolean?][],
	][];
	for (const [slug, title, goal, kind, age, members, messages] of seeds) {
		const createdAt = now - age;
		const r = makeRoom(slug, { title, goal, kind, now: createdAt });
		for (const [k, role] of members) {
			const a = refs[k];
			r.members.set(a.id, memberEntry(slug, a.id, a.name, role, createdAt, a));
		}
		for (const [k, body, msgAge, pinned] of messages)
			pushMsg(r, body, {
				from: k ? refs[k] : undefined,
				pinned,
				at: now - msgAge,
			});
		mockRooms.set(slug, r);
	}
}
seedMockRooms();

export function mountRoomsRoutes(app: Hono) {
	const room404 = (rawSlug: string) => {
		const slug = normalizeSlug(rawSlug);
		const room = mockRooms.get(slug);
		if (!room) throw notFound(`No room "room:${slug}".`);
		return room;
	};
	const panelRoom = (
		prefix: string,
		slugOpt: string | undefined,
		titleOpt: string | undefined,
		goal: string,
		members: [MockAgent, W.RoomRole][],
		bodyFn: (slug: string) => string,
	) => {
		const now = Date.now();
		const slug = slugOpt
			? normalizeSlug(slugOpt)
			: `${prefix}-${normalizeSlug(goal.slice(0, 28))}-${(now % 10000).toString(16)}`;
		const room = makeRoom(slug, {
			title:
				titleOpt?.trim() || `${defaultTitle(prefix)}: ${goal.slice(0, 64)}`,
			goal,
			kind: "committee",
			now,
		});
		for (const [a, role] of members)
			room.members.set(a.id, memberEntry(slug, a.id, a.name, role, now));
		const roomMessage = pushMsg(room, bodyFn(slug), { pinned: true, at: now });
		mockRooms.set(slug, room);
		broadcastRoom({ slug, action: "created", message: roomMessage, seq: 1 });
		return {
			room: summarizeRoom(room),
			roomMessage,
			receipts: [] as W.Receipt[],
		};
	};

	app.get("/rooms", (c) =>
		c.json({
			items: [...mockRooms.values()]
				.filter((r) => c.req.query("archived") === "1" || !r.archived)
				.sort((a, b) => b.updatedAt - a.updatedAt)
				.map(summarizeRoom),
		}),
	);
	app.post("/rooms", async (c) => {
		const b = (await jsonBody(c.req.raw)) as Record<string, unknown>;
		if (!b.slug || typeof b.slug !== "string")
			throw badRequest("slug: required");
		const slug = normalizeSlug(b.slug);
		const now = Date.now();
		const existing = mockRooms.get(slug);
		const room =
			existing ??
			makeRoom(slug, {
				title: b.title as string | undefined,
				goal: b.goal as string | null | undefined,
				kind: b.kind as W.RoomKind | undefined,
				now,
			});
		if (typeof b.title === "string") room.title = b.title.trim() || room.title;
		if (b.goal !== undefined) room.goal = b.goal as string | null;
		if (b.kind !== undefined) room.kind = b.kind as W.RoomKind;
		for (const spec of (b.members as string[] | undefined) ?? [])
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
		const panel = chosen.map((a) => `@${a.name} (${a.harness})`).join(", ");
		return c.json(
			panelRoom(
				"committee",
				b.slug,
				b.title,
				topic,
				chosen.map((a) => [a, "member"]),
				() =>
					`@all Committee debate started.\nTopic: ${topic}\nPanel: ${panel}\n\nRules: Read-only analysis only (do not edit files).`,
			),
		);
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
			const cands = [
				FIX.codex,
				FIX.auth,
				FIX.omp,
				...agents.filter((a) => !a.softArchived && a.status !== "offline"),
			].filter((a) => a.id !== target?.id);
			advisor =
				cands.find((a) => !target || a.harness !== target.harness) ??
				cands[0] ??
				FIX.codex;
		}
		const members: [MockAgent, W.RoomRole][] = [
			[advisor, "verifier"],
			...(target && target.id !== advisor.id
				? [[target, "member"] as [MockAgent, W.RoomRole]]
				: []),
		];
		const targetLine = target
			? `\nSubject session: agent:${target.name} (${target.harness}).`
			: "";
		return c.json(
			panelRoom(
				"advisor",
				b.slug,
				b.title,
				question,
				members,
				(slug) =>
					`@${advisor.name} Read-only second opinion requested.\nQuestion: ${question}${targetLine}\n\nProvide a concise critique, edge cases, and recommendation in room:${slug}. Do not modify files.`,
			),
		);
	});
	app.get("/rooms/:slug", (c) => {
		const room = room404(param(c, "slug"));
		const sinceSeq = Number(c.req.query("sinceSeq") ?? 0) || 0;
		const limit = intParam(c, "limit", 100, 500);
		return c.json({
			room: summarizeRoom(room),
			messages: room.messages.filter((m) => m.seq > sinceSeq).slice(-limit),
			pinned: room.messages.filter((m) => m.pinned),
		} satisfies W.RoomDetail);
	});
	app.post("/rooms/:slug/messages", async (c) => {
		const slug = normalizeSlug(param(c, "slug"));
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
		const roomMessage = pushMsg(room, body, {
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
		const room = room404(param(c, "slug"));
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
		const room = room404(param(c, "slug"));
		room.members.delete(param(c, "memberId"));
		room.updatedAt = Date.now();
		broadcastRoom({ slug: room.slug, action: "member" });
		return c.json({ room: summarizeRoom(room) });
	});
	app.post("/rooms/:slug/messages/:msgId/pin", async (c) => {
		const room = room404(param(c, "slug"));
		const msgId = param(c, "msgId");
		const msg = room.messages.find((m) => m.id === msgId);
		if (!msg) throw notFound(`No message "${msgId}".`);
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
		const room = room404(param(c, "slug"));
		const b = await optBody(c.req.raw);
		room.archived = b.archived !== undefined ? Boolean(b.archived) : true;
		room.updatedAt = Date.now();
		broadcastRoom({ slug: room.slug, action: "archived" });
		return c.json({ room: summarizeRoom(room) });
	});
}
