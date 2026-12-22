import type * as W from "../../src/http/wire.ts";
import {
	agentById,
	agents,
	FIX,
	type MockAgent,
	makeApproval,
} from "./data.ts";
import {
	badRequest,
	bootState,
	faultsState,
	LIVE,
	rand,
	STREAM,
	transcriptFrames,
	transcriptHolds,
	transcriptQuiet,
} from "./http.ts";
import { queueList } from "./queue.ts";
import { step as transcriptStep } from "./transcript.ts";

export interface SseDeps {
	attention: () => W.AttentionList;
	treeNodes: (
		group: W.TreeGroup,
		filter?: string,
		sort?: W.TreeSort,
	) => W.TreeNode[];
	childNodes: (id: string, filter?: string, sort?: W.TreeSort) => W.TreeNode[];
	row: (a: MockAgent) => W.AgentRow;
	matching: (selector: string) => MockAgent[];
	wakeTotals: (rows: MockAgent[]) => Record<W.Wake, number>;
	sortAgents: (list: MockAgent[], sort?: W.AgentSort) => MockAgent[];
	sent: Map<string, unknown>;
	receiptsOf: (
		s: never,
	) => Omit<
		W.ReceiptsPage,
		"items" | "total" | "replies" | "nextCursor" | "message" | "totals"
	> &
		W.ReceiptsPage;
	advanceReceipts: (now: number) => void;
}
let deps!: SseDeps;
export const setSseDeps = (d: SseDeps) => {
	deps = d;
};

const encoder = new TextEncoder();
export const codexPlans = new Map<string, { id: string; text: string }>();
const RETAIN_MS = 5 * 60_000;
type TopicKind =
	| "attention"
	| "tree"
	| "children"
	| "agent"
	| "query"
	| "results"
	| "receipts"
	| "transcript"
	| "queue";
interface Computed {
	event: W.ServerEventName;
	full: Record<string, unknown>;
	state: Map<string, string>;
	diff: (prev: Map<string, string>) => Record<string, unknown> | null;
}
interface Stream {
	id: string;
	sub: W.Subscription;
	topics: Map<string, Map<string, string> | null>;
	push: ((chunk: string) => void) | null;
	detachedAt: number;
	close?: () => void;
}
export const streams = new Map<string, Stream>();
const EMPTY_SUB: W.Subscription = {
	expanded: [],
	window: null,
	session: null,
	query: null,
	results: null,
	receipts: [],
};
const topicKey = (kind: TopicKind, ...args: string[]) =>
	JSON.stringify([kind, ...args]);

function topicsOf(sub: W.Subscription): string[] {
	const keys = [topicKey("attention")];
	const filter = sub.window?.filter ?? "";
	const sort = sub.window?.sort ? [sub.window.sort] : [];
	if (sub.window)
		keys.push(topicKey("tree", sub.window.group, filter, ...sort));
	for (const id of sub.expanded)
		keys.push(topicKey("children", id, filter, ...sort));
	if (sub.session)
		keys.push(
			topicKey("agent", sub.session),
			topicKey("transcript", sub.session),
		);
	if (sub.query !== null) keys.push(topicKey("query", sub.query));
	if (sub.results) {
		const r = sub.results;
		keys.push(
			topicKey(
				"results",
				r.selector,
				r.sort ?? "attention",
				String(r.offset ?? 0),
				String(r.limit ?? 50),
			),
		);
	}
	for (const id of sub.receipts) keys.push(topicKey("receipts", id));
	for (const id of sub.queue ?? []) keys.push(topicKey("queue", id));
	return keys;
}

const compareKey = (value: unknown) =>
	JSON.stringify(value, (k, v) =>
		(k === "lastSeen" || k === "lastActive") && typeof v === "number"
			? Math.floor(v / 60_000)
			: v,
	);

type WithoutFull<T> = T extends unknown ? Omit<T, "full"> : never;
function whole<K extends W.ServerEventName>(
	event: K,
	payload: WithoutFull<W.ServerEvents[K]>,
): Computed {
	const state = new Map([["", compareKey(payload)]]);
	return {
		event,
		full: payload as Record<string, unknown>,
		state,
		diff: (prev) => (prev.get("") === state.get("") ? null : payload),
	};
}

function list(
	event: "tree" | "children",
	head: Record<string, unknown>,
	items: W.TreeNode[],
): Computed {
	const state = new Map(items.map((n) => [n.id, compareKey(n)]));
	const ids = items.map((n) => n.id);
	state.set("", JSON.stringify(ids));
	const full: W.ListUpdate<W.TreeNode> = {
		full: true,
		items,
		total: items.length,
	};
	return {
		event,
		full: { ...head, ...full },
		state,
		diff: (prev) => {
			const changed = items.filter((n) => prev.get(n.id) !== state.get(n.id));
			const removed = [...prev.keys()].filter(
				(id) => id !== "" && !state.has(id),
			);
			if (!changed.length && !removed.length && prev.get("") === state.get(""))
				return null;
			return {
				...head,
				items: changed,
				removed,
				order: ids,
				total: items.length,
			};
		},
	};
}

function safe<T>(fn: () => T, fallback: T): T {
	try {
		return fn();
	} catch {
		return fallback;
	}
}

export function compute(key: string): Computed | null {
	const [kind, a = "", b = "", c = "", d = ""] = JSON.parse(key) as [
		TopicKind,
		...string[],
	];
	switch (kind) {
		case "attention":
			return whole("attention", deps.attention());
		case "tree":
			return list(
				"tree",
				{ group: a, filter: b, ...(c ? { sort: c } : {}) },
				deps.treeNodes(
					a as W.TreeGroup,
					b || undefined,
					(c || undefined) as W.TreeSort | undefined,
				),
			);
		case "children":
			return list(
				"children",
				{ nodeId: a, filter: b, ...(c ? { sort: c } : {}) },
				safe(
					() =>
						deps.childNodes(
							a,
							b || undefined,
							(c || undefined) as W.TreeSort | undefined,
						),
					[],
				),
			);
		case "agent": {
			const ag = agentById.get(a);
			return whole("agent", {
				id: a,
				agent: ag && ag.status !== "offline" ? deps.row(ag) : null,
			});
		}
		case "query": {
			const rows = deps.matching(a);
			return whole("query", {
				selector: a,
				total: rows.length,
				machines: new Set(rows.map((r) => r.machineId)).size,
				totals: deps.wakeTotals(rows),
			});
		}
		case "results": {
			const offset = Number(c) || 0;
			const limit = Number(d) || 50;
			const all = deps.sortAgents(deps.matching(a), b as W.AgentSort);
			return whole("results", {
				selector: a,
				sort: b as W.AgentSort,
				offset,
				limit,
				items: all.slice(offset, offset + limit).map(deps.row),
				total: all.length,
				machines: new Set(all.map((x) => x.machineId)).size,
			});
		}
		case "receipts": {
			const s = deps.sent.get(a);
			return whole(
				"receipts",
				s
					? { messageId: a, ...deps.receiptsOf(s as never) }
					: { messageId: a, missing: true },
			);
		}
		case "transcript":
			return null;
		case "queue":
			return whole("queue", { ...queueList(a) });
	}
}

export const frame = (
	stream: Stream,
	event: W.ServerEventName,
	data: unknown,
) =>
	`id: ${bootState.id}.${stream.id}.${++bootState.seq}\nevent: ${event}\ndata: ${JSON.stringify(data)}\n\n`;

export function write<K extends W.ServerEventName>(
	stream: Stream,
	event: K,
	data: W.ServerEvents[K],
) {
	if (event === "transcript") {
		const agent = (data as { agent: string }).agent;
		if (transcriptQuiet.has(agent)) return;
		if (stream.push)
			transcriptFrames.set(agent, (transcriptFrames.get(agent) ?? 0) + 1);
	}
	stream.push?.(frame(stream, event, data));
}

function snapshot(stream: Stream, key: string, resuming = false) {
	const c = compute(key);
	if (!c) {
		const [, agent] = JSON.parse(key) as [string, string];
		stream.topics.set(key, null);
		if (resuming)
			write(stream, "gap", { reason: "expired", topic: "transcript", agent });
		return;
	}
	stream.topics.set(key, c.state);
	stream.push?.(frame(stream, c.event, { ...c.full, full: true }));
}

export function setSubscription(stream: Stream, sub: W.Subscription) {
	const next = topicsOf(sub);
	stream.sub = sub;
	for (const key of [...stream.topics.keys()])
		if (!next.includes(key)) stream.topics.delete(key);
	for (const key of next) if (!stream.topics.has(key)) snapshot(stream, key);
}

export function refresh(stream: Stream) {
	for (const [key, prev] of stream.topics) {
		if (prev === null) continue;
		const c = compute(key);
		if (!c) continue;
		const diff = c.diff(prev);
		stream.topics.set(key, c.state);
		if (diff) stream.push?.(frame(stream, c.event, { ...diff, full: false }));
	}
}

export function openStream(req: Request): Response {
	const last = req.headers.get("last-event-id");
	const m = last ? /^([\w-]+)\.([\w-]+)\.(\d+)$/.exec(last.trim()) : null;
	const existing = m && m[1] === bootState.id ? streams.get(m[2]!) : undefined;
	const stream: Stream = existing ?? {
		id: `s${Math.floor(rand() * 1e12).toString(36)}`,
		sub: EMPTY_SUB,
		topics: new Map(),
		push: null,
		detachedAt: 0,
	};
	streams.set(stream.id, stream);
	let ping: ReturnType<typeof setInterval> | undefined;
	let ctrl: ReadableStreamDefaultController<Uint8Array> | null = null;
	const detach = () => {
		clearInterval(ping);
		if (stream.push === push) {
			stream.push = null;
			stream.detachedAt = Date.now();
		}
	};
	const push = (chunk: string) => {
		try {
			ctrl?.enqueue(encoder.encode(chunk));
		} catch {
			detach();
		}
	};
	const body = new ReadableStream<Uint8Array>({
		start(controller) {
			ctrl = controller;
			stream.push = push;
			stream.close = () => {
				detach();
				try {
					controller.close();
				} catch {}
			};
			stream.detachedAt = 0;
			write(stream, "ready", {
				streamId: stream.id,
				bootId: bootState.id,
				resumed: Boolean(existing),
			});
			if (existing)
				for (const key of [...stream.topics.keys()])
					snapshot(stream, key, true);
			else {
				if (last) write(stream, "gap", { reason: "expired" });
				setSubscription(stream, EMPTY_SUB);
			}
			ping = setInterval(() => push(": keepalive\n\n"), 15_000);
		},
		cancel: detach,
	});
	req.signal.addEventListener("abort", detach);
	return new Response(body, {
		headers: {
			"Content-Type": "text/event-stream; charset=utf-8",
			"X-Accel-Buffering": "no",
		},
	});
}

const SUB_KEYS = new Set([
	"expanded",
	"window",
	"session",
	"query",
	"results",
	"receipts",
	"changes",
	"subagents",
	"queue",
	"git",
]);
export function parseSubscription(raw: unknown): W.Subscription {
	if (!raw || typeof raw !== "object" || Array.isArray(raw))
		throw badRequest("the body must be a JSON object");
	const o = raw as Record<string, unknown>;
	for (const k of Object.keys(o))
		if (!SUB_KEYS.has(k)) throw badRequest(`request: unrecognized key "${k}"`);
	const strings = (k: string) => {
		const v = o[k] ?? [];
		if (!Array.isArray(v) || !v.every((x) => typeof x === "string"))
			throw badRequest(`${k}: expected an array of strings`);
		return v as string[];
	};
	const nullableString = (k: string) => {
		const v = o[k] ?? null;
		if (v !== null && typeof v !== "string")
			throw badRequest(`${k}: expected a string or null`);
		return v as string | null;
	};
	return {
		expanded: strings("expanded"),
		window: (o.window ?? null) as W.Subscription["window"],
		session: nullableString("session"),
		query: nullableString("query"),
		results: (o.results ?? null) as W.Subscription["results"],
		receipts: strings("receipts"),
		changes: (o.changes ?? null) as W.Subscription["changes"],
		subagents: strings("subagents"),
		queue: strings("queue"),
		git: strings("git"),
	};
}

const STATUSES: MockAgent["status"][] = ["busy", "idle"];
setInterval(() => {
	const now = Date.now();
	if (LIVE) {
		for (let i = 0; i < 12; i++) {
			const a = agents[Math.floor(rand() * agents.length)]!;
			if (a.fixed || a.status === "offline" || a.status === "needs-you")
				continue;
			const s = STATUSES[Math.floor(rand() * 2)]!;
			if (s !== a.status) {
				a.status = s;
				a.statusSince = now;
			}
			a.lastActive = now;
		}
	}
	deps.advanceReceipts(now);
	for (const [id, s] of streams) {
		if (!s.push) {
			if (now - s.detachedAt > RETAIN_MS) streams.delete(id);
			continue;
		}
		refresh(s);
		const session = s.sub.session;
		if (session && STREAM) {
			const a = agentById.get(session);
			if (
				a?.hasTranscript &&
				!transcriptHolds.has(a.id) &&
				!faultsState.rules.some(
					(f) => f.hold && f.path === `/agents/${a.id}/transcript`,
				) &&
				a.status !== "offline" &&
				(a.fixed ? a !== FIX.xss : true)
			) {
				const events = transcriptStep(a);
				if (events.length) write(s, "transcript", { agent: a.id, events });
			}
		}
	}
}, 700);

export const broadcastEvent = <K extends W.ServerEventName>(
	event: K,
	data: W.ServerEvents[K],
) => {
	for (const s of streams.values()) if (s.push) write(s, event, data);
};
export const refreshAllStreams = () => {
	for (const s of streams.values()) if (s.push) refresh(s);
};
export function broadcastAttention() {
	const c = compute(topicKey("attention"))!;
	for (const s of streams.values()) {
		if (!s.push) continue;
		const prev = s.topics.get(topicKey("attention"));
		if (!prev) continue;
		const diff = c.diff(prev);
		s.topics.set(topicKey("attention"), c.state);
		if (diff) s.push(frame(s, "attention", { ...diff, full: false }));
	}
}
if (LIVE)
	setInterval(() => {
		const cand = agents.filter((a) => !a.fixed && a.status === "busy");
		const a = cand[Math.floor(rand() * cand.length)];
		if (!a) return;
		Object.assign(a, {
			status: "needs-you",
			needs: "approval",
			approval: makeApproval(a, "Bash"),
			statusSince: Date.now(),
		});
		broadcastAttention();
	}, 45000);
