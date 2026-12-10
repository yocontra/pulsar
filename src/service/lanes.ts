import { randomUUID } from "node:crypto";
import { SLUG_RE } from "../address.ts";
import type {
	LaneCreateParams,
	LaneDetail,
	LaneSummary,
	LaneTaskInfo,
	LaneTaskInput,
	ServerEvents,
} from "../http/wire.ts";
import { RpcError } from "../rpc.ts";
import type { Store } from "../store.ts";

/**
 * SQLite-backed task lanes (`lane:<slug>`) with dependency DAG validation,
 * atomic first-ready task claiming, heartbeated leases, and automatic retry /
 * expired-lease reclamation so swarm workers can pull work without polling loops
 * or file-level collisions.
 */

const DEFAULT_LEASE_SEC = 300;
const MIN_LEASE_SEC = 10;
const MAX_LEASE_SEC = 86_400;

export interface LanesOptions {
	store: Store;
	now?: () => number;
	onEvent?: (ev: ServerEvents["lane"]) => void;
	onRoomNotice?: (roomSlug: string, text: string) => void;
}

export class LanesService {
	private readonly store: Store;
	private readonly now: () => number;
	private readonly onEvent?: (ev: ServerEvents["lane"]) => void;
	private readonly onRoomNotice?: (roomSlug: string, text: string) => void;

	constructor(opts: LanesOptions) {
		this.store = opts.store;
		this.now = opts.now ?? Date.now;
		this.onEvent = opts.onEvent;
		this.onRoomNotice = opts.onRoomNotice;
	}

	list(opts: { includeArchived?: boolean } = {}): LaneSummary[] {
		return this.store.listLanes(opts);
	}

	get(slug: string): LaneDetail | null {
		const clean = slug.trim().toLowerCase();
		const lane = this.store.getLane(clean);
		if (!lane) return null;
		const tasks = this.store.listLaneTasks(clean);
		return { lane, tasks };
	}

	create(
		params: LaneCreateParams,
		caller: { id?: string | null; name?: string | null } = {},
	): LaneDetail {
		const slug = params.slug.trim().toLowerCase();
		if (!SLUG_RE.test(slug)) {
			throw new RpcError(
				"bad_request",
				`Invalid lane slug "${params.slug}": use lowercase letters, digits, hyphens, or underscores.`,
			);
		}
		const title = params.title.trim();
		if (!title) throw new RpcError("bad_request", "Lane title is required.");
		if (this.store.getLane(slug)) {
			throw new RpcError("conflict", `Lane lane:${slug} already exists.`);
		}
		const roomSlug = params.roomSlug?.trim().toLowerCase() || null;
		if (roomSlug && !SLUG_RE.test(roomSlug)) {
			throw new RpcError(
				"bad_request",
				`Invalid linked room slug "${params.roomSlug}".`,
			);
		}
		const staged = this.prepareTaskBatch([], params.tasks ?? []);
		const ts = this.now();
		this.store.transaction(() => {
			this.store.createLane({
				slug,
				title: title.slice(0, 200),
				goal: params.goal?.trim().slice(0, 2000) || null,
				roomSlug,
				createdBy: caller.id ?? null,
				now: ts,
			});
			for (const item of staged) {
				this.store.addLaneTask({
					id: item.id,
					laneSlug: slug,
					title: item.title,
					description: item.description,
					priority: item.priority,
					deps: item.deps,
					files: item.files,
					maxAttempts: item.maxAttempts,
					now: ts,
				});
			}
		});
		this.onEvent?.({ slug, action: "created" });
		return this.get(slug)!;
	}

	addTasks(slug: string, inputs: LaneTaskInput[]): LaneDetail {
		const clean = slug.trim().toLowerCase();
		const lane = this.store.getLane(clean);
		if (!lane) throw new RpcError("not_found", `No lane lane:${clean}.`);
		if (!inputs.length)
			throw new RpcError("bad_request", "Provide at least one task.");
		const existing = this.store.listLaneTasks(clean);
		const staged = this.prepareTaskBatch(existing, inputs);
		const ts = this.now();
		let lastId: string | undefined;
		this.store.transaction(() => {
			for (const item of staged) {
				this.store.addLaneTask({
					id: item.id,
					laneSlug: clean,
					title: item.title,
					description: item.description,
					priority: item.priority,
					deps: item.deps,
					files: item.files,
					maxAttempts: item.maxAttempts,
					now: ts,
				});
				lastId = item.id;
			}
		});
		this.onEvent?.({ slug: clean, action: "updated", taskId: lastId });
		return this.get(clean)!;
	}

	claim(
		slug: string,
		owner: { id: string; name: string },
		opts: { leaseSec?: number } = {},
	): LaneTaskInfo | null {
		const clean = slug.trim().toLowerCase();
		const lane = this.store.getLane(clean);
		if (!lane) throw new RpcError("not_found", `No lane lane:${clean}.`);
		const sec = Math.min(
			Math.max(Math.round(opts.leaseSec ?? DEFAULT_LEASE_SEC), MIN_LEASE_SEC),
			MAX_LEASE_SEC,
		);
		const task = this.store.claimNextLaneTask({
			laneSlug: clean,
			ownerId: owner.id,
			ownerName: owner.name,
			leaseMs: sec * 1000,
			now: this.now(),
		});
		if (task) {
			this.onEvent?.({ slug: clean, action: "task", taskId: task.id });
		}
		return task;
	}

	heartbeat(
		taskId: string,
		ownerId: string | null,
		leaseSec = DEFAULT_LEASE_SEC,
	): LaneTaskInfo {
		const task = this.store.getLaneTask(taskId);
		if (!task) throw new RpcError("not_found", `No task ${taskId}.`);
		if (task.status !== "claimed") {
			throw new RpcError(
				"conflict",
				`Task ${taskId} is ${task.status} and cannot be heartbeated.`,
			);
		}
		if (ownerId && task.ownerId && task.ownerId !== ownerId) {
			throw new RpcError(
				"forbidden",
				`Task ${taskId} is claimed by ${task.ownerName ?? task.ownerId}.`,
			);
		}
		const sec = Math.min(
			Math.max(Math.round(leaseSec), MIN_LEASE_SEC),
			MAX_LEASE_SEC,
		);
		const ts = this.now();
		const updated = this.store.heartbeatLaneTask(taskId, ts + sec * 1000, ts);
		if (!updated) throw new RpcError("conflict", `Task ${taskId} changed.`);
		this.onEvent?.({
			slug: updated.laneSlug,
			action: "task",
			taskId: updated.id,
		});
		return updated;
	}

	complete(
		taskId: string,
		ownerId: string | null,
		result?: string | null,
	): LaneTaskInfo {
		const task = this.store.getLaneTask(taskId);
		if (!task) throw new RpcError("not_found", `No task ${taskId}.`);
		if (
			ownerId &&
			task.status === "claimed" &&
			task.ownerId &&
			task.ownerId !== ownerId
		) {
			throw new RpcError(
				"forbidden",
				`Task ${taskId} is claimed by ${task.ownerName ?? task.ownerId}.`,
			);
		}
		if (task.status !== "claimed" && task.status !== "pending") {
			throw new RpcError(
				"conflict",
				`Task ${taskId} is already ${task.status}.`,
			);
		}
		const updated = this.store.completeLaneTask(
			taskId,
			result?.trim().slice(0, 8000) || null,
			this.now(),
		);
		if (!updated)
			throw new RpcError("conflict", `Could not complete ${taskId}.`);
		this.onEvent?.({
			slug: updated.laneSlug,
			action: "task",
			taskId: updated.id,
		});
		const detail = this.store.getLane(updated.laneSlug);
		if (detail?.roomSlug) {
			const remaining = detail.counts.pending + detail.counts.claimed;
			this.onRoomNotice?.(
				detail.roomSlug,
				remaining === 0
					? `[lane:${detail.slug}] All ${detail.counts.done}/${detail.counts.total} tasks complete (${updated.id}: ${updated.title}).`
					: `[lane:${detail.slug}] Completed ${updated.id} (${updated.title}). ${remaining} task(s) remaining.`,
			);
		}
		return updated;
	}

	fail(
		taskId: string,
		ownerId: string | null,
		error?: string | null,
	): LaneTaskInfo {
		const task = this.store.getLaneTask(taskId);
		if (!task) throw new RpcError("not_found", `No task ${taskId}.`);
		if (
			ownerId &&
			task.status === "claimed" &&
			task.ownerId &&
			task.ownerId !== ownerId
		) {
			throw new RpcError(
				"forbidden",
				`Task ${taskId} is claimed by ${task.ownerName ?? task.ownerId}.`,
			);
		}
		if (task.status !== "claimed" && task.status !== "pending") {
			throw new RpcError(
				"conflict",
				`Task ${taskId} is already ${task.status}.`,
			);
		}
		const updated = this.store.failLaneTask(
			taskId,
			error?.trim().slice(0, 2000) || "failed",
			this.now(),
		);
		if (!updated) throw new RpcError("conflict", `Could not fail ${taskId}.`);
		this.onEvent?.({
			slug: updated.laneSlug,
			action: "task",
			taskId: updated.id,
		});
		if (updated.status === "failed") {
			const lane = this.store.getLane(updated.laneSlug);
			if (lane?.roomSlug) {
				this.onRoomNotice?.(
					lane.roomSlug,
					`[lane:${lane.slug}] Task ${updated.id} failed after ${updated.attempts} attempt(s): ${updated.error ?? "unknown error"}`,
				);
			}
		}
		return updated;
	}

	requeue(taskId: string): LaneTaskInfo {
		const updated = this.store.requeueLaneTask(taskId, this.now());
		if (!updated) throw new RpcError("not_found", `No task ${taskId}.`);
		this.onEvent?.({
			slug: updated.laneSlug,
			action: "task",
			taskId: updated.id,
		});
		return updated;
	}

	cancel(taskId: string): LaneTaskInfo {
		const existing = this.store.getLaneTask(taskId);
		if (!existing) throw new RpcError("not_found", `No task ${taskId}.`);
		const updated = this.store.cancelLaneTask(taskId, this.now());
		if (!updated) {
			throw new RpcError(
				"conflict",
				`Task ${taskId} is already ${existing.status}.`,
			);
		}
		this.onEvent?.({
			slug: updated.laneSlug,
			action: "task",
			taskId: updated.id,
		});
		return updated;
	}

	reclaimExpired(now = this.now()): { requeued: string[]; failed: string[] } {
		const res = this.store.reclaimExpiredLaneTasks(now);
		const touched = new Set<string>();
		for (const id of [...res.requeued, ...res.failed]) {
			const t = this.store.getLaneTask(id);
			if (t) touched.add(t.laneSlug);
		}
		for (const slug of touched) {
			this.onEvent?.({ slug, action: "updated" });
		}
		return res;
	}

	/** Validates IDs, missing deps, and cycles before mutating SQLite. */
	private prepareTaskBatch(
		existing: LaneTaskInfo[],
		inputs: LaneTaskInput[],
	): Array<{
		id: string;
		title: string;
		description: string | null;
		priority: number;
		deps: string[];
		files: string[];
		maxAttempts: number;
	}> {
		const knownIds = new Set(existing.map((t) => t.id));
		const batch = inputs.map((raw) => {
			const title = raw.title.trim();
			if (!title)
				throw new RpcError("bad_request", "Every lane task requires a title.");
			const id = raw.id?.trim() || `t_${randomUUID().slice(0, 8)}`;
			if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(id)) {
				throw new RpcError("bad_request", `Invalid task id "${id}".`);
			}
			if (knownIds.has(id)) {
				throw new RpcError("conflict", `Duplicate task id "${id}".`);
			}
			knownIds.add(id);
			return {
				id,
				title: title.slice(0, 240),
				description: raw.description?.trim().slice(0, 8000) || null,
				priority: Math.min(Math.max(Math.round(raw.priority ?? 0), -100), 100),
				deps: [
					...new Set((raw.deps ?? []).map((d) => d.trim()).filter(Boolean)),
				],
				files: [
					...new Set((raw.files ?? []).map((f) => f.trim()).filter(Boolean)),
				].slice(0, 64),
				maxAttempts: Math.min(
					Math.max(Math.round(raw.maxAttempts ?? 3), 1),
					20,
				),
			};
		});

		const graph = new Map<string, string[]>();
		for (const t of existing) graph.set(t.id, t.deps);
		for (const t of batch) graph.set(t.id, t.deps);

		for (const t of batch) {
			for (const dep of t.deps) {
				if (dep === t.id) {
					throw new RpcError(
						"bad_request",
						`Task "${t.id}" cannot depend on itself.`,
					);
				}
				if (!graph.has(dep)) {
					throw new RpcError(
						"bad_request",
						`Task "${t.id}" depends on unknown task "${dep}".`,
					);
				}
			}
		}

		// DFS cycle detection.
		const state = new Map<string, 1 | 2>();
		const visit = (id: string): void => {
			const s = state.get(id);
			if (s === 2) return;
			if (s === 1) {
				throw new RpcError(
					"bad_request",
					`Dependency cycle detected involving task "${id}".`,
				);
			}
			state.set(id, 1);
			for (const dep of graph.get(id) ?? []) visit(dep);
			state.set(id, 2);
		};
		for (const id of graph.keys()) visit(id);
		return batch;
	}
}
