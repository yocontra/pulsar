import { hashKey, type Query, type QueryClient } from "@tanstack/react-query";
import type {
	AgentRow,
	Approval,
	AttentionList,
	ServerEvent,
	ServerEvents,
	SubagentRow,
	Subscription,
	TranscriptEvent,
	TreeNode,
} from "../api/types.ts";
import { keys } from "./keys.ts";
import {
	type AgentPages,
	applyListUpdate,
	applyResults,
	applyTranscriptLive,
	type ListData,
	patchAttentionRows,
	patchPlainRows,
	patchTreeRows,
	type TranscriptData,
} from "./patch.ts";
import { deriveSubscription, type Mounted, subscriptionKey } from "./topics.ts";

export type StreamState = "connecting" | "open" | "retrying" | "closed";

export type Transport = (handlers: {
	onEvent: (e: ServerEvent) => void;
	onState: (s: "open" | "retrying" | "closed") => void;
}) => { close: () => void; nudge?: () => void; lastHeardAt?: () => number };

export interface ApprovalSeen {
	approval: Approval;
	at: number;
}
export const OUTCOME_MS = 60_000;
const SUB_RETRY_MS = 1000;

type Listeners = {
	transcript: { agentId: string; events: TranscriptEvent[] };
	gap: ServerEvents["gap"];
	security: ServerEvents["security"];
	approval: Approval;
	ready: ServerEvents["ready"];
	query: ServerEvents["query"];
	sessionNotice: ServerEvents["sessionNotice"];
	sessionRekey: ServerEvents["sessionRekey"];
	notify: ServerEvents["notify"];
	launch: ServerEvents["launch"];
	limit: ServerEvents["limit"];
	machines: ServerEvents["machines"];
	git: ServerEvents["git"];
	room: ServerEvents["room"];
	lane: ServerEvents["lane"];
	schedule: ServerEvents["schedule"];
};

export interface LiveOptions {
	client: QueryClient;
	transport: Transport;
	subscribe: (streamId: string, sub: Subscription) => Promise<boolean>;
	debounceMs?: number;
	frame?: (fn: () => void) => void;
	now?: () => number;
	setTimeout?: (fn: () => void, ms: number) => unknown;
	clearTimeout?: (t: unknown) => void;
}

export class LiveSync {
	readonly client: QueryClient;
	state: StreamState = "closed";
	streamId: string | null = null;

	private opts: Required<Omit<LiveOptions, "client">>;
	private conn: {
		close: () => void;
		nudge?: () => void;
		lastHeardAt?: () => number;
	} | null = null;
	private mounted = new Map<string, Mounted>();
	private seq = 0;
	private acked = new Set<string>();
	private ackedKey = "";
	private ackedSession: Subscription["session"] = null;
	/** The session the daemon follows, as far as this client knows. */
	private followed: Subscription["session"] = null;
	/** Sessions that read a page and then lost the stream, or never had it. */
	private missed = new Set<string>();
	/** Live Git statuses of this stream. */
	private liveGit = new Set<string>();
	/**
	 * What arrived during a read. The page of that read can be older, so the
	 * patches apply to it again, or `again` starts one more read.
	 */
	private during = new Map<
		string,
		{ patches: ((d: never) => unknown)[]; again: boolean }
	>();
	private subscriptionEpoch = 0;
	private subTimer: unknown;
	private subRetryMs = SUB_RETRY_MS;
	private inflight: {
		id: string;
		key: string;
		epoch: number;
		done: Promise<void>;
	} | null = null;
	private stateListeners = new Set<() => void>();
	private listeners: {
		[K in keyof Listeners]: Set<(v: Listeners[K]) => void>;
	} = {
		transcript: new Set(),
		gap: new Set(),
		security: new Set(),
		approval: new Set(),
		ready: new Set(),
		query: new Set(),
		sessionNotice: new Set(),
		sessionRekey: new Set(),
		notify: new Set(),
		launch: new Set(),
		limit: new Set(),
		machines: new Set(),
		git: new Set(),
		room: new Set(),
		lane: new Set(),
		schedule: new Set(),
	};
	private transcriptBatch = new Map<string, TranscriptEvent[]>();
	private frameQueued = false;
	private unwatch: (() => void) | null = null;
	version = 0;

	constructor(o: LiveOptions) {
		this.client = o.client;
		this.opts = {
			transport: o.transport,
			subscribe: o.subscribe,
			debounceMs: o.debounceMs ?? 250,
			frame: o.frame ?? ((fn) => setTimeout(fn, 16)),
			now: o.now ?? Date.now,
			setTimeout: o.setTimeout ?? ((fn, ms) => setTimeout(fn, ms)),
			clearTimeout:
				o.clearTimeout ??
				((t) => clearTimeout(t as ReturnType<typeof setTimeout>)),
		};
		for (const q of this.client.getQueryCache().getAll()) this.track(q);
		this.unwatch = this.client.getQueryCache().subscribe((e) => {
			if (
				e.type === "observerAdded" ||
				e.type === "observerRemoved" ||
				e.type === "observerOptionsUpdated"
			)
				this.track(e.query);
			else if (e.type === "removed") {
				this.during.delete(e.query.queryHash);
				this.untrack(e.query.queryHash);
			} else if (e.type === "updated") {
				const { type } = e.action;
				if (type === "success" && !e.action.manual) this.readDone(e.query);
				else if (type === "fetch" || type === "error" || type === "setState")
					this.during.delete(e.query.queryHash);
			}
		});
	}

	start() {
		if (this.conn) return;
		this.setState("connecting");
		this.conn = this.opts.transport({
			onEvent: (e) => this.onEvent(e),
			onState: (s) => {
				if (s === "retrying") {
					this.streamId = null;
					this.clearAck();
				}
				this.setState(s);
			},
		});
	}

	stop() {
		const c = this.conn;
		this.conn = null;
		this.streamId = null;
		this.clearAck();
		c?.close();
		this.setState("closed");
	}

	reconnectNow() {
		if (!this.conn) {
			this.start();
			return;
		}
		this.streamId = null;
		this.clearAck();
		this.setState("connecting");
		if (this.conn.nudge) {
			this.conn.nudge();
		} else {
			this.stop();
			this.start();
		}
	}

	isStale(maxAgeMs: number): boolean {
		const last = this.conn?.lastHeardAt?.();
		return last !== undefined && this.opts.now() - last >= maxAgeMs;
	}

	dispose() {
		this.stop();
		this.unwatch?.();
		this.opts.clearTimeout(this.subTimer);
	}

	get connected() {
		return this.state === "open";
	}

	isCovered(queryHash: string): boolean {
		return this.state === "open" && this.acked.has(queryHash);
	}

	subscribeState(fn: () => void): () => void {
		this.stateListeners.add(fn);
		return () => this.stateListeners.delete(fn);
	}

	on<K extends keyof Listeners>(
		type: K,
		fn: (v: Listeners[K]) => void,
	): () => void {
		this.listeners[type].add(fn);
		return () => this.listeners[type].delete(fn);
	}

	private emit<K extends keyof Listeners>(type: K, v: Listeners[K]) {
		for (const fn of [...this.listeners[type]]) fn(v);
	}

	private setState(s: StreamState) {
		if (this.state === s) return;
		this.state = s;
		this.changed();
	}

	private changed() {
		this.version++;
		for (const fn of [...this.stateListeners]) fn();
	}

	private clearAck() {
		this.ackedKey = "";
		this.ackedSession = null;
		this.subscriptionEpoch++;
		if (this.acked.size) {
			this.acked = new Set();
			this.changed();
		}
	}

	/**
	 * The stream ID to send with a page read of `agentId`. The daemon moves the
	 * stream to that session, so a mounted session that is not the current one
	 * reads without it. An opening session is not mounted yet and needs it: the
	 * events between its page and its subscription arrive on the stream.
	 */
	streamFor(agentId: string, opening = false): string | null {
		if (!this.streamId) return null;
		if (
			!opening &&
			this.mounted.has(hashKey(keys.transcript(agentId))) &&
			this.current().sub.session !== agentId
		) {
			this.missed.add(agentId);
			return null;
		}
		this.follow(agentId);
		this.missed.delete(agentId);
		return this.streamId;
	}

	private arrivals(q: Query | undefined) {
		if (q?.state.fetchStatus !== "fetching") return null;
		let held = this.during.get(q.queryHash);
		if (!held) {
			held = { patches: [], again: false };
			this.during.set(q.queryHash, held);
		}
		return held;
	}

	/** False when no read of this query is in progress. */
	private readAgain(queryKey: readonly unknown[]): boolean {
		const held = this.arrivals(this.client.getQueryCache().find({ queryKey }));
		if (held) held.again = true;
		return !!held;
	}

	private readDone(q: Query) {
		const held = this.during.get(q.queryHash);
		if (!held) return;
		this.during.delete(q.queryHash);
		if (held.patches.length)
			this.client.setQueryData(q.queryKey, (d: unknown) =>
				held.patches.reduce((data, patch) => patch(data as never), d),
			);
		if (held.again)
			queueMicrotask(
				() =>
					void this.client.invalidateQueries({
						queryKey: q.queryKey,
						exact: true,
					}),
			);
	}

	/** Puts whole data from the stream. A read in progress is older: drop it. */
	private put(queryKey: readonly unknown[], data: unknown) {
		void this.client.cancelQueries({ queryKey, exact: true });
		this.client.setQueryData(queryKey, data);
	}

	/**
	 * The daemon sends the current data with each new topic, but not for Git:
	 * a change between the read and the subscription needs one more read.
	 */
	private rereadGit(covered: Set<string>) {
		const before = this.liveGit;
		this.liveGit = new Set();
		for (const [hash, m] of this.mounted) {
			if (m.key[0] !== "git" || !covered.has(hash)) continue;
			this.liveGit.add(hash);
			if (before.has(hash)) continue;
			if (this.readAgain(m.key)) continue;
			if (this.client.getQueryData(m.key) !== undefined)
				void this.client.invalidateQueries({ queryKey: m.key, exact: true });
		}
	}

	private follow(session: Subscription["session"]) {
		if (this.followed && this.followed !== session)
			this.missed.add(this.followed);
		this.followed = session;
	}

	/** A subscription brings no snapshot: read what the session missed. */
	private caughtUp(session: Subscription["session"]) {
		this.follow(session);
		if (!session || this.current().sub.session !== session) return;
		const queryKey = keys.transcript(session);
		if (this.mounted.has(hashKey(queryKey)) && this.missed.delete(session))
			void this.client.invalidateQueries({ queryKey });
	}

	async followedTranscript(streamId: string, agentId: string): Promise<void> {
		if (this.streamId !== streamId) return;
		const { sub } = this.current();
		if (
			sub.session === agentId &&
			(!this.ackedKey || this.ackedSession === agentId)
		)
			return;
		this.clearAck();
		await this.flush();
	}

	private track(q: Query) {
		const hash = q.queryHash;
		if (q.isActive()) {
			if (!this.mounted.has(hash))
				this.mounted.set(hash, { key: q.queryKey, seq: ++this.seq });
		} else if (!this.mounted.delete(hash)) return;
		this.scheduleSubscription();
	}

	private untrack(hash: string) {
		if (this.mounted.delete(hash)) this.scheduleSubscription();
	}

	current() {
		return deriveSubscription([...this.mounted.values()]);
	}

	private scheduleSubscription() {
		this.opts.clearTimeout(this.subTimer);
		if (!this.streamId) return;
		this.flushIn(this.opts.debounceMs);
	}

	private flushIn(ms: number) {
		this.subTimer = this.opts.setTimeout(() => void this.flush(), ms);
	}

	/** The daemon can have the old subscription or the new one: ask again. */
	private subscribeFailed() {
		if (this.followed) this.missed.add(this.followed);
		this.clearAck();
		// A change of the page during the request has its own timer.
		if (this.subTimer !== undefined) return;
		this.flushIn(this.subRetryMs);
		this.subRetryMs = Math.min(this.subRetryMs * 2, 15_000);
	}

	async flush(): Promise<void> {
		this.opts.clearTimeout(this.subTimer);
		this.subTimer = undefined;
		const id = this.streamId;
		if (!id) return;
		const pending = this.inflight;
		if (pending?.id === id) {
			await pending.done;
			if (this.streamId !== id) return;
			if (
				pending.epoch === this.subscriptionEpoch &&
				pending.key === subscriptionKey(this.current().sub)
			)
				return;
			return this.flush();
		}
		const { sub, covered } = this.current();
		const key = subscriptionKey(sub);
		if (key === this.ackedKey) {
			this.setAcked(covered);
			return;
		}
		const epoch = this.subscriptionEpoch;
		const done = this.opts
			.subscribe(id, sub)
			.catch(() => false)
			.then((ok) => {
				if (this.streamId !== id || this.subscriptionEpoch !== epoch) return;
				if (!ok) return this.subscribeFailed();
				this.subRetryMs = SUB_RETRY_MS;
				this.ackedKey = key;
				this.ackedSession = sub.session;
				this.caughtUp(sub.session);
				this.rereadGit(covered);
				const desired = this.current();
				this.setAcked(
					subscriptionKey(desired.sub) === key ? desired.covered : covered,
				);
			})
			.catch(() => {})
			.finally(() => {
				if (this.inflight?.done === done) this.inflight = null;
			});
		this.inflight = { id, key, epoch, done };
		return done;
	}

	private setAcked(covered: Set<string>) {
		const same =
			covered.size === this.acked.size &&
			[...covered].every((h) => this.acked.has(h));
		if (same) return;
		this.acked = covered;
		this.changed();
	}

	onEvent(e: ServerEvent) {
		const c = this.client;
		switch (e.type) {
			case "ready":
				this.streamId = e.data.streamId;
				this.subRetryMs = SUB_RETRY_MS;
				this.liveGit.clear();
				this.clearAck();
				this.emit("ready", e.data);
				void this.flush();
				break;
			case "tree":
				this.eachData<ListData<TreeNode>>(
					(k) =>
						k[0] === "tree" && k[1] === e.data.group && k[2] === e.data.filter,
					(d, k) =>
						applyListUpdate(
							d,
							e.data,
							e.data.sort && k[3] === e.data.sort ? () => true : undefined,
						),
				);
				for (const n of e.data.items) if (n.agent) this.patchAgent(n.agent);
				break;
			case "children":
				this.eachData<ListData<TreeNode>>(
					(k) =>
						k[0] === "children" &&
						k[1] === e.data.nodeId &&
						k[2] === e.data.filter,
					(d, k) =>
						applyListUpdate(
							d,
							e.data,
							e.data.sort && k[3] === e.data.sort
								? () => true
								: !e.data.sort && k[3] === "recent"
									? (n) => !!n.agent
									: undefined,
						),
				);
				for (const n of e.data.items) if (n.agent) this.patchAgent(n.agent);
				break;
			case "subagents": {
				const data = e.data;
				this.eachData<ListData<SubagentRow>>(
					(k) => k[0] === "subagents" && k[1] === data.agentId,
					(d) => applyListUpdate(d, data),
				);
				for (const row of data.items)
					if (c.getQueryData(keys.subagent(row.id)))
						c.setQueryData<SubagentRow>(keys.subagent(row.id), row);
				break;
			}
			case "agent":
				if (e.data.agent) {
					if (c.getQueryState(keys.agent(e.data.id)))
						this.put(keys.agent(e.data.id), e.data.agent);
					this.patchAgent(e.data.agent);
				} else {
					this.readAgain(keys.agent(e.data.id));
					void c.invalidateQueries({ queryKey: keys.agent(e.data.id) });
				}
				break;
			case "results":
				this.eachData<AgentPages>(
					(k) =>
						k[0] === "agents" &&
						k[1] === e.data.selector &&
						k[2] === e.data.sort &&
						k[3] === e.data.limit &&
						e.data.offset === 0,
					(d) => applyResults(d, e.data),
				);
				for (const a of e.data.items) this.patchAgent(a);
				break;
			case "query":
				this.put(keys.count(e.data.selector), {
					total: e.data.total,
					machines: e.data.machines,
					totals: e.data.totals,
				});
				this.emit("query", e.data);
				break;
			case "attention": {
				const list: AttentionList = {
					items: e.data.items,
					total: e.data.total,
				};
				this.put(keys.attention(), list);
				for (const i of list.items) this.patchAgent(i.agent, "attention");
				break;
			}
			case "approval": {
				const a = e.data.approval;
				this.put(keys.approval(a.requestId), a);
				const now = this.opts.now();
				c.setQueryData<ApprovalSeen[]>(keys.approvals(), (prev = []) => [
					...prev.filter(
						(s) =>
							s.approval.requestId !== a.requestId &&
							(s.approval.state === "pending" || now - s.at < OUTCOME_MS),
					),
					{ approval: a, at: now },
				]);
				this.emit("approval", a);
				break;
			}
			case "receipts":
				if ("missing" in e.data) break;
				this.put(keys.receipts(e.data.messageId), e.data);
				break;
			case "transcript":
				this.queueTranscript(e.data.agent, e.data.events);
				break;
			case "queue":
				this.put(keys.queue(e.data.agentId), e.data);
				break;
			case "changes":
				this.put(keys.changes(e.data.agent, e.data.mode), e.data);
				if (e.data.mode === "worktree")
					this.put(keys.changesPeek(e.data.agent), e.data);
				break;
			case "sessionRekey":
				this.emit("sessionRekey", e.data);
				break;
			case "sessionNotice":
				this.emit("sessionNotice", e.data);
				break;
			case "notify":
				this.emit("notify", e.data);
				break;
			case "launch":
				this.emit("launch", e.data);
				break;
			case "limit":
				void c.invalidateQueries({ queryKey: ["usage"] });
				void c.invalidateQueries({ queryKey: ["usageLimits"] });
				this.emit("limit", e.data);
				break;
			case "usage":
				void c.invalidateQueries({ queryKey: ["usage"] });
				void c.invalidateQueries({ queryKey: ["agentUsage"] });
				void c.invalidateQueries({ queryKey: ["usageLimits"] });
				break;
			case "git":
				this.readAgain(["git", "status", e.data.agentId]);
				invalidateGit(c, e.data.agentId);
				this.emit("git", e.data);
				break;
			case "machines":
				this.emit("machines", e.data);
				break;
			case "room":
				this.emit("room", e.data);
				break;
			case "lane":
				this.emit("lane", e.data);
				break;
			case "schedule":
				this.emit("schedule", e.data);
				break;
			case "hitl":
				void c.invalidateQueries({ queryKey: keys.attention() });
				break;
			case "guardrails":
				break;
			case "security":
				void c.invalidateQueries({ queryKey: keys.passkeys() });
				void c.invalidateQueries({ queryKey: keys.sessions() });
				this.emit("security", e.data);
				break;
			case "gap":
				if (e.data.topic === "transcript") {
					if (e.data.agent)
						void c.invalidateQueries({
							queryKey: keys.transcript(e.data.agent),
						});
				} else void c.invalidateQueries({ refetchType: "active" });
				this.emit("gap", e.data);
				break;
		}
	}

	private eachData<T>(
		match: (key: readonly unknown[]) => boolean,
		fn: (d: T, key: readonly unknown[]) => T,
	) {
		for (const q of this.client.getQueryCache().getAll()) {
			if (!match(q.queryKey)) continue;
			this.arrivals(q)?.patches.push((d: T) => fn(d, q.queryKey));
			if (q.state.data === undefined) continue;
			const prev = q.state.data as T;
			const next = fn(prev, q.queryKey);
			if (next !== prev) this.client.setQueryData(q.queryKey, next);
		}
	}

	patchAgent(row: AgentRow, skip?: string) {
		patchAgentRows(this.client, row, skip);
	}

	private queueTranscript(agentId: string, events: TranscriptEvent[]) {
		const batch = this.transcriptBatch.get(agentId);
		if (batch) batch.push(...events);
		else this.transcriptBatch.set(agentId, [...events]);
		if (this.frameQueued) return;
		this.frameQueued = true;
		this.opts.frame(() => this.flushTranscripts());
	}

	flushTranscripts() {
		this.frameQueued = false;
		const batches = this.transcriptBatch;
		this.transcriptBatch = new Map();
		for (const [agentId, events] of batches) {
			const key = keys.transcript(agentId);
			if (this.client.getQueryData(key) !== undefined)
				this.client.setQueryData<TranscriptData>(key, (d) =>
					d ? applyTranscriptLive(d, events) : d,
				);
			this.emit("transcript", { agentId, events });
			if (events.some((e) => e.kind === "system" && e.text === "gap"))
				void this.client.invalidateQueries({ queryKey: key });
		}
	}
}

export const queryHash = (key: readonly unknown[]) => hashKey(key);

export function invalidateGit(c: QueryClient, agentId: string) {
	for (const queryKey of [
		["git", "status", agentId],
		["git", "pr", agentId],
		["git", "review", agentId],
	])
		void c.invalidateQueries({ queryKey, exact: true });
	void c.invalidateQueries({ queryKey: ["issue", agentId] });
}

export function patchAgentRows(c: QueryClient, row: AgentRow, skip?: string) {
	if (c.getQueryData(keys.agent(row.id)) !== undefined)
		c.setQueryData(keys.agent(row.id), row);
	for (const q of c.getQueryCache().getAll()) {
		const name = q.queryKey[0];
		const d = q.state.data;
		if (d === undefined || d === null || name === skip) continue;
		let next: unknown = d;
		if (name === "tree" || name === "children")
			next = patchTreeRows(d as ListData<TreeNode>, row);
		else if (name === "attention")
			next = patchAttentionRows(d as AttentionList, row);
		else if (name === "recent")
			next = patchPlainRows(d as { items: AgentRow[] }, row);
		else if (name === "agents") {
			const p = d as AgentPages;
			let hit = false;
			const pages = p.pages.map((pg) => {
				const n = patchPlainRows(pg, row);
				if (n !== pg) hit = true;
				return n as typeof pg;
			});
			if (hit) next = { ...p, pages };
		}
		if (next !== d) c.setQueryData(q.queryKey, next);
	}
}
