import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import type {
	ServerEvents,
	WatcherFilter,
	WatcherInfo,
	WatcherRunInfo,
	WatcherRunStatus,
} from "../http/wire.ts";
import { fail } from "../rpc.ts";
import type { Store } from "../store.ts";
import type { EventBus, ServiceEvents } from "./events.ts";
import {
	type WatcherRunState,
	watcherRunTransition,
} from "./watcher-run-state.ts";

export type WatchableEventName = "room" | "lane" | "agent:status" | "message";

export interface MatchedWatcherEvent {
	event: WatchableEventName;
	data: ServiceEvents[WatchableEventName];
	threadKey: string;
	eventKey: string;
}

export interface WatcherCreateParams {
	name: string;
	filter: WatcherFilter;
	target: string;
	prompt: string;
	cooldownSec?: number;
}

export interface WatcherUpdateParams {
	name?: string;
	filter?: WatcherFilter;
	target?: string;
	prompt?: string;
	cooldownSec?: number;
}

export interface WatcherExecutionContext {
	runId: string;
	attempt: number;
	threadKey: string;
	eventKey: string;
}

export type WatcherExecutionResult =
	| {
			status: WatcherRunStatus;
			detail?: string | null;
	  }
	| undefined;

export interface WatchersOptions {
	store: Store;
	events?: EventBus;
	now?: () => number;
	execute?: (
		watcher: WatcherInfo,
		ev: MatchedWatcherEvent,
		ctx: WatcherExecutionContext,
	) => Promise<WatcherExecutionResult>;
	onEvent?: (ev: ServerEvents["watcher"]) => void;
	maxAttempts?: number;
	baseBackoffMs?: number;
	sleep?: (ms: number) => Promise<void>;
}

const VALID_EVENTS = new Set<WatchableEventName>([
	"room",
	"lane",
	"agent:status",
	"message",
]);
const MENTION_RE = /(?:^|[\s(])@([a-zA-Z0-9._:@/-]{1,64})/g;
const DEFAULT_MAX_ATTEMPTS = 5;
const DEFAULT_BASE_BACKOFF_MS = 200;

const stripPrefix = (v: string, p: string) =>
	v.startsWith(p) ? v.slice(p.length) : v;

function extractMentionsLower(text: string): Set<string> {
	const found = new Set<string>();
	for (const m of text.matchAll(MENTION_RE)) {
		const tok = m[1]?.replace(/[.,!?;:)]+$/, "").toLowerCase();
		if (tok) found.add(tok);
	}
	return found;
}

function defaultSleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

function validateFilter(raw: WatcherFilter): WatcherFilter {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
		fail("bad_request", "Watcher filter must be an object.");
	}
	if (raw.event !== undefined && !VALID_EVENTS.has(raw.event)) {
		fail(
			"bad_request",
			`Invalid watcher event "${raw.event}". Expected room, lane, agent:status, or message.`,
		);
	}
	const out: WatcherFilter = {};
	if (raw.event) out.event = raw.event;
	if (typeof raw.room === "string" && raw.room.trim())
		out.room = stripPrefix(raw.room.trim().toLowerCase(), "room:");
	if (typeof raw.lane === "string" && raw.lane.trim())
		out.lane = stripPrefix(raw.lane.trim().toLowerCase(), "lane:");
	if (typeof raw.status === "string" && raw.status.trim())
		out.status = raw.status.trim();
	if (typeof raw.mention === "string" && raw.mention.trim())
		out.mention = raw.mention.trim().replace(/^@/, "").toLowerCase();
	if (typeof raw.source === "string" && raw.source.trim())
		out.source = raw.source.trim();
	if (
		raw.labels &&
		typeof raw.labels === "object" &&
		!Array.isArray(raw.labels)
	) {
		const clean: Record<string, string> = {};
		for (const [k, v] of Object.entries(raw.labels)) {
			if (typeof k === "string" && k.trim() && typeof v === "string") {
				clean[k.trim()] = v;
			}
		}
		if (Object.keys(clean).length > 0) out.labels = clean;
	}
	return out;
}

export class WatchersService {
	private readonly store: Store;
	private readonly events?: EventBus;
	private readonly now: () => number;
	private readonly execute?: WatchersOptions["execute"];
	private readonly onEvent?: (ev: ServerEvents["watcher"]) => void;
	private readonly maxAttempts: number;
	private readonly baseBackoffMs: number;
	private readonly sleep: (ms: number) => Promise<void>;
	private readonly unsubs: Array<() => void> = [];
	private readonly queues = new Map<string, Promise<void>>();
	private readonly activeWatchers = new AsyncLocalStorage<Set<string>>();
	private readonly pending = new Set<Promise<void>>();

	constructor(opts: WatchersOptions) {
		this.store = opts.store;
		this.events = opts.events;
		this.now = opts.now ?? Date.now;
		this.execute = opts.execute;
		this.onEvent = opts.onEvent;
		this.maxAttempts = Math.max(1, opts.maxAttempts ?? DEFAULT_MAX_ATTEMPTS);
		this.baseBackoffMs = Math.max(
			0,
			opts.baseBackoffMs ?? DEFAULT_BASE_BACKOFF_MS,
		);
		this.sleep = opts.sleep ?? defaultSleep;
	}

	start(): void {
		this.store.closeOpenWatcherRuns(
			"Pulsar stopped before this run ended.",
			this.now(),
		);
		if (!this.events || this.unsubs.length > 0) return;
		for (const evName of VALID_EVENTS) {
			this.unsubs.push(
				this.events.on(evName, (data) => {
					this.dispatch(evName, data);
				}),
			);
		}
	}

	stop(): void {
		while (this.unsubs.length > 0) {
			this.unsubs.pop()?.();
		}
	}

	list(): WatcherInfo[] {
		return this.store.listWatchers();
	}

	get(id: string): WatcherInfo | null {
		return this.store.getWatcher(id);
	}

	runs(id: string, limit = 25): WatcherRunInfo[] {
		this.requireWatcher(id);
		return this.store.listWatcherRuns(id, limit);
	}

	private requireWatcher(id: string): WatcherInfo {
		const w = this.store.getWatcher(id);
		if (!w) fail("not_found", `No watcher ${id}.`);
		return w;
	}

	create(
		params: WatcherCreateParams,
		caller: { id?: string | null } = {},
	): WatcherInfo {
		const name = params.name.trim();
		if (!name) fail("bad_request", "Watcher name is required.");
		const target = params.target.trim();
		if (!target) fail("bad_request", "Watcher target is required.");
		const prompt = params.prompt.trim();
		if (!prompt) fail("bad_request", "Watcher prompt is required.");
		const filter = validateFilter(params.filter);
		const cooldownSec = Math.max(0, Math.round(params.cooldownSec ?? 0));
		const ts = this.now();
		const created = this.store.createWatcher({
			id: `watch_${randomUUID().slice(0, 8)}`,
			name: name.slice(0, 120),
			filter,
			target: target.slice(0, 200),
			prompt: prompt.slice(0, 8000),
			cooldownSec,
			status: "active",
			createdBy: caller.id ?? null,
			now: ts,
		});
		this.onEvent?.({ id: created.id, action: "created" });
		return created;
	}

	update(id: string, patch: WatcherUpdateParams): WatcherInfo {
		this.requireWatcher(id);
		const clean: Parameters<Store["updateWatcher"]>[1] = {};
		if (patch.name !== undefined) {
			const name = patch.name.trim();
			if (!name) fail("bad_request", "Watcher name cannot be empty.");
			clean.name = name.slice(0, 120);
		}
		if (patch.target !== undefined) {
			const target = patch.target.trim();
			if (!target) fail("bad_request", "Watcher target cannot be empty.");
			clean.target = target.slice(0, 200);
		}
		if (patch.prompt !== undefined) {
			const prompt = patch.prompt.trim();
			if (!prompt) fail("bad_request", "Watcher prompt cannot be empty.");
			clean.prompt = prompt.slice(0, 8000);
		}
		if (patch.filter !== undefined) clean.filter = validateFilter(patch.filter);
		if (patch.cooldownSec !== undefined)
			clean.cooldownSec = Math.max(0, Math.round(patch.cooldownSec));
		const updated = this.store.updateWatcher(id, clean, this.now());
		if (!updated) fail("not_found", `No watcher ${id}.`);
		this.onEvent?.({ id: updated.id, action: "updated" });
		return updated;
	}

	pause(id: string): WatcherInfo {
		this.requireWatcher(id);
		const updated = this.store.updateWatcher(
			id,
			{ status: "paused" },
			this.now(),
		);
		if (!updated) fail("not_found", `No watcher ${id}.`);
		this.onEvent?.({ id: updated.id, action: "paused" });
		return updated;
	}

	resume(id: string): WatcherInfo {
		this.requireWatcher(id);
		const updated = this.store.updateWatcher(
			id,
			{ status: "active" },
			this.now(),
		);
		if (!updated) fail("not_found", `No watcher ${id}.`);
		this.onEvent?.({ id: updated.id, action: "resumed" });
		return updated;
	}

	delete(id: string): boolean {
		this.requireWatcher(id);
		const removed = this.store.deleteWatcher(id);
		if (removed) this.onEvent?.({ id, action: "deleted" });
		return removed;
	}

	private isSelfWrite(
		watcherId: string,
		eventName: WatchableEventName,
		data: ServiceEvents[WatchableEventName],
	): boolean {
		const chain = this.activeWatchers.getStore();
		if (chain?.has(watcherId)) return true;
		if (chain && chain.size >= 8) return true;
		const tag = `watcher:${watcherId}`;
		if (eventName === "room") {
			const ev = data as ServiceEvents["room"];
			const m = ev.message;
			if (!m) return false;
			if (
				m.fromId === tag ||
				m.provenance?.actor === tag ||
				m.provenance?.via === tag ||
				m.provenance?.source === tag
			)
				return true;
		} else if (eventName === "message") {
			const ev = data as ServiceEvents["message"];
			if (ev.message.fromId === tag) return true;
		}
		return false;
	}

	private matchesFilter(
		filter: WatcherFilter,
		eventName: WatchableEventName,
		data: ServiceEvents[WatchableEventName],
	): boolean {
		if (filter.event && filter.event !== eventName) return false;

		if (filter.room) {
			if (eventName !== "room") return false;
			const ev = data as ServiceEvents["room"];
			if (ev.slug.toLowerCase() !== filter.room.toLowerCase()) return false;
		}

		if (filter.lane) {
			if (eventName !== "lane") return false;
			const ev = data as ServiceEvents["lane"];
			if (ev.slug.toLowerCase() !== filter.lane.toLowerCase()) return false;
		}

		if (filter.status) {
			if (eventName === "agent:status") {
				const ev = data as ServiceEvents["agent:status"];
				if (ev.to !== filter.status) return false;
			} else if (eventName === "lane") {
				const ev = data as ServiceEvents["lane"];
				const task = ev.taskId ? this.store.getLaneTask(ev.taskId) : null;
				const status = task?.status ?? ev.action;
				if (status !== filter.status) return false;
			} else {
				return false;
			}
		}

		if (filter.labels && Object.keys(filter.labels).length > 0) {
			let labels: Record<string, string> | undefined;
			if (eventName === "room") {
				labels = (data as ServiceEvents["room"]).message?.labels;
			} else if (eventName === "lane") {
				const ev = data as ServiceEvents["lane"];
				if (ev.taskId) labels = this.store.getLaneTask(ev.taskId)?.labels;
			}
			if (!labels) return false;
			for (const [k, v] of Object.entries(filter.labels)) {
				if (labels[k] !== v) return false;
			}
		}

		if (filter.mention) {
			const needle = filter.mention.replace(/^@/, "").toLowerCase();
			if (eventName === "room") {
				const m = (data as ServiceEvents["room"]).message;
				if (!m) return false;
				const hasMention =
					m.mentions.some((x) => x.toLowerCase() === needle) ||
					extractMentionsLower(m.body).has(needle);
				if (!hasMention) return false;
			} else if (eventName === "message") {
				const m = (data as ServiceEvents["message"]).message;
				if (!extractMentionsLower(m.body).has(needle)) return false;
			} else {
				return false;
			}
		}

		if (filter.source) {
			const want = filter.source.toLowerCase();
			if (eventName === "room") {
				const m = (data as ServiceEvents["room"]).message;
				const src = (
					m?.provenance?.source ??
					m?.provenance?.actor ??
					m?.fromId ??
					""
				).toLowerCase();
				if (src !== want && !src.includes(want)) return false;
			} else if (eventName === "message") {
				const src = (
					data as ServiceEvents["message"]
				).message.fromId.toLowerCase();
				if (src !== want && !src.includes(want)) return false;
			} else {
				return false;
			}
		}

		return true;
	}

	private threadAndEventKey(
		eventName: WatchableEventName,
		data: ServiceEvents[WatchableEventName],
	): { threadKey: string; eventKey: string } {
		if (eventName === "room") {
			const ev = data as ServiceEvents["room"];
			const m = ev.message;
			const thread = m?.replyTo ?? m?.id ?? "root";
			return {
				threadKey: `room:${ev.slug}:${thread}`,
				eventKey: `room:${ev.slug}:${ev.action}:${m?.id ?? ev.seq ?? this.now()}`,
			};
		}
		if (eventName === "lane") {
			const ev = data as ServiceEvents["lane"];
			return {
				threadKey: `lane:${ev.slug}`,
				eventKey: `lane:${ev.slug}:${ev.action}:${ev.taskId ?? this.now()}`,
			};
		}
		if (eventName === "agent:status") {
			const ev = data as ServiceEvents["agent:status"];
			return {
				threadKey: `agent:${ev.agentId}`,
				eventKey: `agent:status:${ev.agentId}:${ev.from}->${ev.to}:${ev.at}`,
			};
		}
		const ev = data as ServiceEvents["message"];
		return {
			threadKey: `thread:${ev.message.threadId}`,
			eventKey: `message:${ev.message.id}`,
		};
	}

	dispatch(
		eventName: WatchableEventName,
		data: ServiceEvents[WatchableEventName],
	): number {
		const active = this.store.listWatchers("active");
		if (active.length === 0) return 0;
		const { threadKey, eventKey } = this.threadAndEventKey(eventName, data);
		let enqueued = 0;

		for (const watcher of active) {
			if (this.isSelfWrite(watcher.id, eventName, data)) continue;
			if (!this.matchesFilter(watcher.filter, eventName, data)) continue;

			const ts = this.now();
			if (
				watcher.cooldownSec > 0 &&
				watcher.lastFiredAt !== null &&
				ts - watcher.lastFiredAt < watcher.cooldownSec * 1000
			) {
				const runId = `wrun_${randomUUID().slice(0, 8)}`;
				this.store.recordWatcherRun({
					id: runId,
					watcherId: watcher.id,
					threadKey,
					eventKey,
					attempts: 1,
					status: "skipped",
					detail: "cooldown",
					startedAt: ts,
					finishedAt: ts,
				});
				continue;
			}

			// Mark fired synchronously before queueing so bursts respect cooldown.
			this.store.updateWatcher(watcher.id, { lastFiredAt: ts }, ts);
			this.enqueue(watcher.id, { event: eventName, data, threadKey, eventKey });
			enqueued++;
		}
		return enqueued;
	}

	private enqueue(watcherId: string, ev: MatchedWatcherEvent): void {
		const queueKey = `${watcherId}::${ev.threadKey}`;
		const prev = this.queues.get(queueKey) ?? Promise.resolve();
		const job = prev
			.then(() => this.runWithRetries(watcherId, ev))
			.catch(() => {
				// Isolated failure: never poison the thread queue.
			});
		this.queues.set(queueKey, job);
		this.pending.add(job);
		void job.finally(() => {
			this.pending.delete(job);
			if (this.queues.get(queueKey) === job) {
				this.queues.delete(queueKey);
			}
		});
	}

	private async runWithRetries(
		watcherId: string,
		ev: MatchedWatcherEvent,
	): Promise<void> {
		const watcher = this.store.getWatcher(watcherId);
		if (watcher?.status !== "active") return;

		const runId = `wrun_${randomUUID().slice(0, 8)}`;
		const startedAt = this.now();
		this.store.recordWatcherRun({
			id: runId,
			watcherId,
			threadKey: ev.threadKey,
			eventKey: ev.eventKey,
			attempts: 0,
			status: "ok",
			detail: null,
			startedAt,
			finishedAt: null,
		});

		let run: WatcherRunState = {
			phase: "waiting",
			attempts: 0,
			lastError: null,
		};
		while (run.phase !== "finished") {
			if (run.attempts > 0 && this.baseBackoffMs > 0) {
				await this.sleep(this.baseBackoffMs * 2 ** (run.attempts - 1));
			}
			const current = this.store.getWatcher(watcherId);
			if (current?.status !== "active") {
				this.saveRun(runId, watcherRunTransition(run, { type: "stop" })!);
				return;
			}
			run = watcherRunTransition(run, { type: "start" })!;
			const result = await this.attempt(current, ev, runId, run.attempts);
			run = watcherRunTransition(run, {
				type: "result",
				...result,
				attemptsLeft: run.attempts < this.maxAttempts,
			})!;
			this.saveRun(runId, run);
		}

		this.store.updateWatcher(
			watcherId,
			{
				lastStatus: run.status,
				lastError: run.status === "failed" ? run.detail : null,
			},
			this.now(),
		);
		this.onEvent?.({ id: watcherId, action: "fired" });
	}

	private async attempt(
		watcher: WatcherInfo,
		ev: MatchedWatcherEvent,
		runId: string,
		attempt: number,
	): Promise<{ status: WatcherRunStatus; detail: string | null }> {
		const { execute } = this;
		if (!execute) return { status: "ok", detail: "noop" };
		try {
			const currentIds = new Set(this.activeWatchers.getStore());
			currentIds.add(watcher.id);
			const res = await this.activeWatchers.run(currentIds, async () =>
				execute(watcher, ev, {
					runId,
					attempt,
					threadKey: ev.threadKey,
					eventKey: ev.eventKey,
				}),
			);
			return { status: res?.status ?? "ok", detail: res?.detail ?? null };
		} catch (err) {
			return {
				status: "error",
				detail: err instanceof Error ? err.message : String(err),
			};
		}
	}

	/** An open row has no `finished_at`. Its status is that of the last attempt. */
	private saveRun(runId: string, run: WatcherRunState): void {
		if (run.phase === "running") return;
		const finished = run.phase === "finished";
		this.store.finishWatcherRun(
			runId,
			run.attempts,
			finished ? run.status : "error",
			finished ? run.detail : run.lastError,
			finished ? this.now() : null,
		);
	}

	async drain(): Promise<void> {
		while (this.pending.size > 0) {
			await Promise.allSettled([...this.pending]);
		}
	}
}
