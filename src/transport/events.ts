import { randomBytes } from "node:crypto";
import type {
	AgentRow,
	ChangesMode,
	ChangesSummary,
	QueueItem,
	SubagentRow,
	Subscription,
} from "../http/wire.ts";
import type { PulsarService } from "../service/index.ts";
import { isAddress } from "../service/pool.ts";
import { machineSilent } from "../service/queue.ts";
import {
	type AgentSort,
	encodeCursor,
	type TreeGroup,
	type TreeSort,
} from "../service/views.ts";
import type { TranscriptEvent } from "../transcripts/types.ts";

export type { Subscription } from "../http/wire.ts";

export const EMPTY_SUBSCRIPTION: Subscription = {
	expanded: [],
	window: null,
	session: null,
	query: null,
	results: null,
	receipts: [],
	changes: null,
};

export interface HubOptions {
	coalesceMs?: number;
	retainMs?: number;
	queueMax?: number;
	maxStreamsPerLogin?: number;
	keepaliveMs?: number;
	gitPollMs?: number;
}

type TopicKind =
	| "attention"
	| "tree"
	| "children"
	| "agent"
	| "query"
	| "results"
	| "receipts"
	| "transcript"
	| "changes"
	| "approvals"
	| "security"
	| "notify"
	| "launches"
	| "subagents"
	| "queue"
	| "git";

const PASS_THROUGH = new Set<TopicKind>([
	"approvals",
	"security",
	"notify",
	"launches",
]);
const NO_REFRESH = new Set<TopicKind>([
	...PASS_THROUGH,
	"transcript",
	"changes",
	"git",
]);

interface TopicEvent {
	seq: number;
	at: number;
	event: string;
	data: unknown;
}

interface Topic {
	key: string;
	kind: TopicKind;
	args: string[];
	state: Map<string, string> | null;
	events: TopicEvent[];
	floor: number;
	off?: (() => void) | null;
	pending?: TranscriptEvent[];
	flushing?: boolean;
	last?: ChangesSummary | null;
	remote?: SubagentRow[];
	remoteQueue?: QueueItem[];
	queuePartial?: string | null;
	reloadQueue?: () => void;
}

interface Connection {
	push(chunk: string): void;
	close(): void;
}

interface Stream {
	id: string;
	login: string;
	sub: Subscription;
	topics: Set<string>;
	since: Map<string, number>;
	conn: Connection | null;
	detachedAt: number;
	queue: string[];
	wake: (() => void) | null;
}

function compareKey(value: unknown): string {
	return JSON.stringify(value, (k, v) =>
		(k === "lastSeen" || k === "lastActive") && typeof v === "number"
			? Math.floor(v / 60_000)
			: v,
	);
}

function topicKey(kind: TopicKind, ...args: string[]) {
	return JSON.stringify([kind, ...args]);
}

function topicsOf(sub: Subscription, login: string): string[] {
	const keys = [
		topicKey("attention"),
		topicKey("approvals"),
		topicKey("security"),
		topicKey("notify"),
		topicKey("launches"),
	];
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
	if (sub.changes)
		keys.push(topicKey("changes", sub.changes.agent, sub.changes.mode));
	for (const id of sub.subagents ?? []) keys.push(topicKey("subagents", id));
	for (const id of sub.queue ?? []) keys.push(topicKey("queue", login, id));
	for (const id of sub.git ?? []) keys.push(topicKey("git", id));
	for (const id of sub.receipts) keys.push(topicKey("receipts", login, id));
	return keys;
}

const encoder = new TextEncoder();

export class EventHub {
	readonly bootId = randomBytes(6).toString("base64url");
	private seq = 0;
	private topics = new Map<string, Topic>();
	private streams = new Map<string, Stream>();
	private readonly service: PulsarService;
	private readonly coalesceMs: number;
	private readonly retainMs: number;
	private readonly queueMax: number;
	private readonly maxStreamsPerLogin: number;
	private readonly keepaliveMs: number;
	private readonly gitPollMs: number;
	private timers: NodeJS.Timeout[] = [];
	private offBus: (() => void) | null = null;
	private offApprovals: (() => void) | null = null;
	private dirty = true;
	private machinesKey = "";
	private lastSignature = "";
	private lastMessageWrites = -1;

	constructor(service: PulsarService, opts: HubOptions = {}) {
		this.service = service;
		this.coalesceMs = opts.coalesceMs ?? 500;
		this.retainMs = opts.retainMs ?? 5 * 60_000;
		this.queueMax = opts.queueMax ?? 256;
		this.maxStreamsPerLogin = opts.maxStreamsPerLogin ?? 32;
		this.keepaliveMs = opts.keepaliveMs ?? 15_000;
		this.gitPollMs = opts.gitPollMs ?? 15_000;
	}

	start() {
		if (this.timers.length > 0) return;
		const tick = setInterval(() => this.tick(), this.coalesceMs);
		const keepalive = setInterval(() => this.keepalive(), this.keepaliveMs);
		const gc = setInterval(() => this.gc(), Math.min(this.retainMs, 30_000));
		for (const t of [tick, keepalive, gc]) t.unref();
		this.timers = [tick, keepalive, gc];
		const notifyEvents = new Set([
			"usage",
			"git",
			"notify",
			"limit",
			"security",
			"launch",
			"sessionNotice",
			"sessionRekey",
			"agent:turn",
			"room",
			"lane",
			"schedule",
			"hitl",
			"guardrails",
			"presence",
			"sessionChat",
			"elevation",
		]);
		this.offBus = this.service.events.onAny((event) => {
			if (!notifyEvents.has(event)) this.dirty = true;
			if (event === "attention") this.refresh(topicKey("attention"));
		});
		const offs: Array<() => void> = [
			...(
				[
					["approval", "approvals"],
					["security", "security"],
					["launch", "launches"],
				] as const
			).map(([ev, key]) =>
				this.service.events.on(ev, (d) => this.publish(topicKey(key), ev, d)),
			),
			this.service.events.on("sessionRekey", ({ from, to }) => {
				for (const prefix of ["", `${this.service.machineId}/`])
					this.publish(
						topicKey("agent", prefix + from),
						"sessionRekey",
						{ from: prefix + from, to: prefix + to },
						false,
					);
			}),
			this.service.events.on("sessionNotice", (data) => {
				const addresses = isAddress(data.agentId)
					? [data.agentId]
					: [data.agentId, `${this.service.machineId}/${data.agentId}`];
				for (const id of addresses)
					this.publish(
						topicKey("transcript", id),
						"sessionNotice",
						{ ...data, agentId: id },
						false,
					);
			}),
			...(
				[
					"notify",
					"limit",
					"usage",
					"git",
					"room",
					"lane",
					"schedule",
					"hitl",
					"guardrails",
					"presence",
					"sessionChat",
					"elevation",
				] as const
			).map((ev) =>
				this.service.events.on(ev, (d) =>
					this.publish(topicKey("notify"), ev, d),
				),
			),
		];
		this.machinesKey = this.service.machinesKey();
		offs.push(
			this.service.events.on("pool", () => {
				const key = this.service.machinesKey();
				if (key === this.machinesKey) return;
				this.machinesKey = key;
				this.publish(topicKey("notify"), "machines", { at: Date.now() });
			}),
		);
		this.offApprovals = () => {
			for (const off of offs) off();
		};
	}

	stop() {
		for (const t of this.timers) clearInterval(t);
		this.timers = [];
		this.offBus?.();
		this.offBus = null;
		this.offApprovals?.();
		this.offApprovals = null;
		for (const s of this.streams.values()) s.conn?.close();
		this.streams.clear();
		for (const t of this.topics.values()) t.off?.();
		this.topics.clear();
	}

	get streamCount() {
		return this.streams.size;
	}

	/** Connected SSE streams only (excludes retained detached streams). */
	get activeStreamCount() {
		let count = 0;
		for (const s of this.streams.values()) {
			if (s.conn !== null) count++;
		}
		return count;
	}

	open(
		login: string,
		lastEventId: string | null,
		signal?: AbortSignal,
	): ReadableStream<Uint8Array> {
		const parsed = this.parseEventId(lastEventId);
		const existing = parsed ? this.streams.get(parsed.streamId) : undefined;
		let stream: Stream;
		let resumed = false;
		if (existing && existing.login === login && parsed) {
			stream = existing;
			existing.conn?.close();
			resumed = true;
		} else {
			stream = {
				id: randomBytes(12).toString("base64url"),
				login,
				sub: EMPTY_SUBSCRIPTION,
				topics: new Set(),
				since: new Map(),
				conn: null,
				detachedAt: 0,
				queue: [],
				wake: null,
			};
			this.limitStreams(login);
			this.streams.set(stream.id, stream);
		}
		const body = this.connect(stream, signal);
		this.write(
			stream,
			"ready",
			{ streamId: stream.id, bootId: this.bootId, resumed },
			resumed && parsed ? parsed.seq : this.seq,
		);
		if (resumed && parsed) this.replay(stream, parsed.seq);
		else {
			if (lastEventId) this.write(stream, "gap", { reason: "expired" });
			this.setSubscription(stream.id, login, EMPTY_SUBSCRIPTION);
		}
		return body;
	}

	private limitStreams(login: string) {
		const mine = [...this.streams.values()].filter((s) => s.login === login);
		const excess = mine.length - this.maxStreamsPerLogin + 1;
		if (excess <= 0) return;
		const order = [
			...mine.filter((s) => !s.conn),
			...mine.filter((s) => s.conn),
		];
		for (const s of order.slice(0, excess)) {
			s.conn?.close();
			this.streams.delete(s.id);
		}
		this.gcTopics();
	}

	setSubscription(
		streamId: string,
		login: string,
		sub: Subscription,
		opts: { opened?: boolean } = {},
	): boolean {
		const stream = this.streams.get(streamId);
		if (!stream || stream.login !== login) return false;
		const next = new Set(topicsOf(sub, login));
		if (opts.opened && sub.session) this.service.interest.note(sub.session);
		stream.sub = sub;
		for (const key of stream.topics)
			if (!next.has(key)) stream.since.delete(key);
		const added = [...next].filter((k) => !stream.topics.has(k));
		stream.topics = next;
		for (const key of added) this.snapshot(stream, key);
		this.gcTopics();
		return true;
	}

	watchSession(streamId: string, login: string, agentId: string): boolean {
		const stream = this.streams.get(streamId);
		if (!stream || stream.login !== login) return false;
		if (stream.sub.session === agentId) return true;
		return this.setSubscription(streamId, login, {
			...stream.sub,
			session: agentId,
		});
	}

	private parseEventId(id: string | null) {
		if (!id) return null;
		const m = /^([\w-]+)\.([\w-]+)\.(\d+)$/.exec(id.trim());
		if (!m || m[1] !== this.bootId) return null;
		return { streamId: m[2]!, seq: Number(m[3]) };
	}

	private connect(
		stream: Stream,
		signal?: AbortSignal,
	): ReadableStream<Uint8Array> {
		stream.queue = [];
		stream.detachedAt = 0;
		let closed = false;
		const onAbort = () => conn.close();
		const conn: Connection = {
			push: (chunk) => {
				if (closed) return;
				if (stream.queue.length >= this.queueMax) {
					stream.queue = [];
					stream.queue.push(this.frame(stream, "gap", { reason: "overflow" }));
				} else stream.queue.push(chunk);
				stream.wake?.();
			},
			close: () => {
				if (closed) return;
				closed = true;
				stream.wake?.();
			},
		};
		stream.conn = conn;
		const detach = () => {
			closed = true;
			signal?.removeEventListener("abort", onAbort);
			if (stream.conn === conn) {
				stream.conn = null;
				stream.detachedAt = Date.now();
				stream.queue = [];
				this.gcTopics();
			}
		};
		if (signal?.aborted) {
			closed = true;
			detach();
		} else {
			signal?.addEventListener("abort", onAbort, { once: true });
		}
		return new ReadableStream<Uint8Array>(
			{
				pull: async (controller) => {
					while (!closed && stream.queue.length === 0)
						await new Promise<void>((resolve) => {
							stream.wake = resolve;
						});
					stream.wake = null;
					if (closed) {
						detach();
						try {
							controller.close();
						} catch {}
						return;
					}
					try {
						controller.enqueue(encoder.encode(stream.queue.shift()!));
					} catch {
						detach();
					}
				},
				cancel: () => detach(),
			},
			{ highWaterMark: 0 },
		);
	}

	private frame(stream: Stream, event: string, data: unknown, seq = this.seq) {
		return `id: ${this.bootId}.${stream.id}.${seq}\nevent: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
	}

	private write(stream: Stream, event: string, data: unknown, seq = this.seq) {
		stream.conn?.push(this.frame(stream, event, data, seq));
	}

	private replay(stream: Stream, seq: number) {
		const missed: TopicEvent[] = [];
		const stale: string[] = [];
		for (const key of stream.topics) {
			const topic = this.topics.get(key);
			const since = stream.since.get(key) ?? Number.POSITIVE_INFINITY;
			if (!topic || since > seq || topic.floor > seq) stale.push(key);
			else for (const e of topic.events) if (e.seq > seq) missed.push(e);
		}
		missed.sort((a, b) => a.seq - b.seq);
		for (const e of missed) this.write(stream, e.event, e.data, e.seq);
		for (const key of stale) this.snapshot(stream, key, true);
	}

	private topic(key: string): Topic {
		let topic = this.topics.get(key);
		if (!topic) {
			const [kind, ...args] = JSON.parse(key) as [TopicKind, ...string[]];
			topic = { key, kind, args, state: null, events: [], floor: this.seq };
			this.topics.set(key, topic);
			const init = {
				transcript: () => this.tailTranscript(topic!),
				changes: () => this.watchChanges(topic!),
				subagents: () => this.watchSubagents(topic!),
				queue: () => this.watchQueue(topic!),
				git: () => this.watchGit(topic!),
			}[kind as "transcript" | "changes" | "subagents" | "queue" | "git"];
			init?.();
		}
		return topic;
	}

	private bindTopic(topic: Topic, attach: () => (() => void) | null) {
		try {
			topic.off = attach();
		} catch {
			topic.off = null;
		}
	}

	private watchPool(topic: Topic, load: () => void) {
		load();
		topic.off = this.service.events.on("pool", load);
	}

	private tailTranscript(topic: Topic) {
		const agentId = topic.args[0] ?? "";
		topic.pending = [];
		this.bindTopic(topic, () =>
			this.service.transcripts.subscribe(agentId, (events) => {
				this.service.subagents.noteEvents(agentId, events);
				topic.pending!.push(...events);
				if (topic.flushing) return;
				topic.flushing = true;
				setImmediate(() => this.flushTranscript(topic));
			}),
		);
	}

	private watchSubagents(topic: Topic) {
		const id = topic.args[0] ?? "";
		const subs = this.service.subagents;
		if (this.service.registry.get(id)) {
			subs.watch(id);
			void subs
				.refresh(id)
				.then(() => {
					if (this.topics.get(topic.key) === topic) this.refresh(topic.key);
				})
				.catch(() => {});
			return;
		}
		this.watchPool(
			topic,
			() =>
				void subs.list(id).then(
					(list) => {
						if (this.topics.get(topic.key) !== topic) return;
						topic.remote = list.items;
						this.refresh(topic.key);
					},
					() => {},
				),
		);
	}

	private watchQueue(topic: Topic) {
		const [login = "", id = ""] = topic.args;
		if (!id.includes("/")) return;
		const user = { kind: "human" as const, login, node: "" };
		let loading = false;
		let again = false;
		const load = () => {
			if (loading) {
				again = true;
				return;
			}
			// After a restart, the agent is unknown until its machine links.
			const agent = this.service.registry.find(id);
			const remote = this.service.registry.pool?.queue;
			if (!agent || !remote) {
				topic.queuePartial = machineSilent().partial;
				return;
			}
			loading = true;
			void remote
				.list(agent.id, user)
				.then(
					(items) => {
						topic.remoteQueue = items;
						topic.queuePartial = null;
					},
					() => {
						topic.queuePartial = machineSilent(agent.machine).partial;
					},
				)
				.finally(() => {
					loading = false;
					if (this.topics.get(topic.key) !== topic) return;
					this.refresh(topic.key);
					if (again) {
						again = false;
						load();
					}
				});
		};
		topic.reloadQueue = load;
		this.watchPool(topic, load);
	}

	private watchGit(topic: Topic) {
		const agentId = topic.args[0] ?? "";
		let stamp: string | null = null;
		this.bindTopic(topic, () =>
			this.service.changes.watch(
				agentId,
				"worktree",
				(s) => {
					if (this.topics.get(topic.key) !== topic) return;
					const first = stamp === null;
					if (s.stamp === stamp) return;
					stamp = s.stamp;
					if (!first) this.publish(topic.key, "git", { agentId });
				},
				{ pollMs: this.gitPollMs },
			),
		);
	}

	private watchChanges(topic: Topic) {
		const [agentId = "", mode = "worktree"] = topic.args;
		topic.last = null;
		this.bindTopic(topic, () =>
			this.service.changes.watch(agentId, mode as ChangesMode, (summary) => {
				if (this.topics.get(topic.key) !== topic) return;
				topic.last = summary;
				this.publish(topic.key, "changes", summary);
			}),
		);
	}

	private flushTranscript(topic: Topic) {
		topic.flushing = false;
		const batch = topic.pending ?? [];
		topic.pending = [];
		if (this.topics.get(topic.key) !== topic || batch.length === 0) return;
		const byId = new Map<string, TranscriptEvent>();
		for (const e of batch) {
			byId.delete(e.id);
			byId.set(e.id, e);
		}
		this.emitTopic(
			topic,
			"transcript",
			{ agent: topic.args[0], events: [...byId.values()] },
			true,
		);
	}

	private snapshot(stream: Stream, key: string, resuming = false) {
		const topic = this.topic(key);
		if (PASS_THROUGH.has(topic.kind)) {
			stream.since.set(key, ++this.seq);
			return;
		}
		if (
			topic.kind === "git" ||
			topic.kind === "changes" ||
			topic.kind === "transcript"
		) {
			stream.since.set(key, ++this.seq);
			if (topic.kind === "git" && resuming)
				this.write(stream, "git", { agentId: topic.args[0] });
			else if (topic.kind === "changes" && topic.last)
				this.write(stream, "changes", topic.last);
			else if (topic.kind === "transcript" && resuming)
				this.write(stream, "gap", {
					reason: "expired",
					topic: "transcript",
					agent: topic.args[0],
				});
			return;
		}
		const current = this.compute(topic);
		if (topic.state === null) topic.state = current.state;
		stream.since.set(key, ++this.seq);
		this.write(stream, current.event, { ...current.full, full: true });
	}

	private emitTopic(topic: Topic, event: string, data: unknown, retain = true) {
		const e: TopicEvent = { seq: ++this.seq, at: Date.now(), event, data };
		if (retain) this.pushTopicEvent(topic, e);
		for (const stream of this.streams.values())
			if (stream.topics.has(topic.key))
				this.write(stream, e.event, e.data, e.seq);
	}

	private publish(key: string, event: string, data: unknown, retain = true) {
		const topic = this.topics.get(key);
		if (topic) this.emitTopic(topic, event, data, retain);
	}

	private refresh(key: string, getRows?: () => AgentRow[]) {
		const topic = this.topics.get(key);
		if (!topic || NO_REFRESH.has(topic.kind)) return;
		const next = this.compute(topic, getRows);
		const diff = next.diff(topic.state ?? new Map());
		topic.state = next.state;
		if (diff) this.emitTopic(topic, next.event, { ...diff, full: false });
	}

	private compute(
		topic: Topic,
		getRows?: () => AgentRow[],
	): {
		event: string;
		full: Record<string, unknown>;
		state: Map<string, string>;
		diff: (prev: Map<string, string>) => Record<string, unknown> | null;
	} {
		const { views } = this.service.app;
		const whole = (event: string, payload: Record<string, unknown>) => {
			const state = new Map([["", compareKey(payload)]]);
			return {
				event,
				full: payload,
				state,
				diff: (prev: Map<string, string>) =>
					prev.get("") === state.get("") ? null : payload,
			};
		};
		const items = <T extends { id: string }>(
			event: string,
			head: Record<string, unknown>,
			list: T[],
		) => {
			const state = new Map(list.map((n) => [n.id, compareKey(n)]));
			const ids = list.map((n) => n.id);
			state.set("", JSON.stringify(ids));
			return {
				event,
				full: { ...head, items: list, total: list.length },
				state,
				diff: (prev: Map<string, string>) => {
					const changed = list.filter(
						(n) => prev.get(n.id) !== state.get(n.id),
					);
					const removed = [...prev.keys()].filter(
						(id) => id !== "" && !state.has(id),
					);
					const reordered = prev.get("") !== state.get("");
					if (!changed.length && !removed.length && !reordered) return null;
					return {
						...head,
						items: changed,
						removed,
						order: ids,
						total: list.length,
					};
				},
			};
		};
		const [a = "", b = "", c = "", d = ""] = topic.args;
		switch (topic.kind) {
			case "attention": {
				const r = views.attention();
				return whole("attention", { items: r.items, total: r.total });
			}
			case "tree":
				return items(
					"tree",
					{ group: a, filter: b, ...(c ? { sort: c } : {}) },
					views.treeNodes(
						a as TreeGroup,
						b || undefined,
						(c || undefined) as TreeSort | undefined,
						getRows?.(),
					),
				);
			case "children":
				return items(
					"children",
					{ nodeId: a, filter: b, ...(c ? { sort: c } : {}) },
					safe(
						() =>
							views.childNodes(
								a,
								b || undefined,
								(c || undefined) as TreeSort | undefined,
								getRows?.(),
							),
						[],
					),
				);
			case "agent": {
				const agent = this.service.registry.find(a);
				const row =
					agent && agent.status !== "gone"
						? ((getRows && !agent.meta.subagentOf
								? getRows().find((r) => r.id === agent.id || r.address === a)
								: undefined) ?? views.row(agent))
						: null;
				return whole("agent", { id: a, agent: row });
			}
			case "query": {
				const rows = views.matching(a, getRows?.());
				const totals: Record<string, number> = {};
				for (const r of rows) totals[r.wake] = (totals[r.wake] ?? 0) + 1;
				return whole("query", {
					selector: a,
					total: rows.length,
					machines: new Set(rows.map((r) => r.machineId)).size,
					totals,
				});
			}
			case "results": {
				const offset = Number(c) || 0;
				const limit = Number(d) || 50;
				const r = views.agents(
					{
						selector: a,
						sort: b as AgentSort,
						limit: offset + limit,
					},
					getRows?.(),
				);
				return whole("results", {
					selector: a,
					sort: b,
					offset,
					limit,
					items: r.items.slice(offset),
					total: r.total,
					machines: r.machines,
				});
			}
			case "receipts": {
				const user = { kind: "human" as const, login: a, node: "" };
				const r = safe(
					() => this.service.app.receipts(user, b, { limit: 100 }),
					null,
				);
				return whole("receipts", {
					messageId: b,
					...(r
						? {
								...r,
								nextCursor:
									r.items.length < r.total
										? encodeCursor(r.items.length)
										: null,
							}
						: { missing: true }),
				});
			}
			case "queue": {
				const user = { kind: "human" as const, login: a, node: "" };
				const queue = this.service.queue;
				const agent = this.service.registry.find(b);
				const partial = topic.queuePartial
					? { partial: topic.queuePartial, partialCode: "machine_silent" }
					: {};
				if (!agent)
					return whole("queue", { agentId: b, items: [], ...partial });
				if (!b.includes("/"))
					return whole("queue", {
						agentId: b,
						items: safe(() => queue.local(user, agent), []),
					});
				const list = [
					...safe(() => queue.outbox(user, agent), []),
					...(topic.remoteQueue ?? []),
				].sort((x, y) => x.createdAt - y.createdAt);
				return whole("queue", {
					agentId: b,
					items: list,
					...partial,
				});
			}
			case "subagents": {
				const list = this.service.registry.get(a)
					? this.service.subagents.cached(a)
					: (topic.remote ?? []);
				return items("subagents", { agentId: a }, list);
			}
			case "transcript":
				return whole("transcript", { agent: a, events: [] });
			case "changes":
			case "approvals":
			case "security":
			case "notify":
			case "launches":
			case "git":
				return whole(topic.kind, {});
		}
	}

	private signature(): string {
		const parts: string[] = [
			String(this.service.registry.pool?.version() ?? 0),
		];
		for (const a of this.service.registry.all())
			parts.push(
				a.id,
				a.name,
				a.status,
				a.inbound,
				a.reach,
				a.project ?? "",
				a.branch ?? "",
				a.model ?? "",
				a.activity ?? "",
				a.machine ?? "",
				a.tags.join(","),
				String(Math.floor(a.lastSeen / 60_000)),
				this.service.registry.needsYou(a.id) ? "!" : "",
			);
		return parts.join("\u0000");
	}

	private tick() {
		if (this.topics.size === 0) return;
		const writes = this.service.store.messageWrites;
		if (writes !== this.lastMessageWrites) {
			this.lastMessageWrites = writes;
			for (const [key, topic] of this.topics)
				if (topic.kind === "receipts") this.refresh(key);
				else if (topic.kind === "queue") {
					topic.reloadQueue?.();
					this.refresh(key);
				}
		}
		const sig = this.signature();
		if (!this.dirty && sig === this.lastSignature) return;
		this.dirty = false;
		this.lastSignature = sig;
		let memoRows: AgentRow[] | null = null;
		const getRows = () => (memoRows ??= this.service.app.views.rows());
		for (const key of [...this.topics.keys()]) this.refresh(key, getRows);
	}

	private keepalive() {
		for (const s of this.streams.values())
			if (s.conn && s.queue.length === 0) s.conn.push(": keepalive\n\n");
	}

	private pushTopicEvent(topic: Topic, e: TopicEvent) {
		topic.events.push(e);
		if (topic.events.length > 1000) {
			const drop = topic.events.length - 1000;
			topic.floor = topic.events[drop - 1]!.seq;
			topic.events.splice(0, drop);
		}
	}

	private gc() {
		const now = Date.now();
		for (const [id, s] of this.streams)
			if (!s.conn && s.detachedAt && now - s.detachedAt > this.retainMs)
				this.streams.delete(id);
		this.gcTopics();
		for (const topic of this.topics.values()) {
			const len = topic.events.length;
			if (!len) continue;
			let cut = 0;
			while (
				cut < len &&
				(now - topic.events[cut]!.at > this.retainMs || len - cut > 1000)
			) {
				cut++;
			}
			if (cut > 0) {
				topic.floor = topic.events[cut - 1]!.seq;
				topic.events.splice(0, cut);
			}
		}
	}

	private gcTopics() {
		const used = new Set<string>();
		const live = new Set<string>();
		for (const s of this.streams.values())
			for (const k of s.topics) {
				used.add(k);
				if (s.conn) live.add(k);
			}
		for (const [key, topic] of this.topics) {
			const keep =
				topic.kind === "transcript" ||
				topic.kind === "changes" ||
				topic.kind === "git"
					? live.has(key)
					: used.has(key);
			if (keep) continue;
			topic.off?.();
			this.topics.delete(key);
		}
	}
}

function safe<T>(fn: () => T, fallback: T): T {
	try {
		return fn();
	} catch {
		return fallback;
	}
}
