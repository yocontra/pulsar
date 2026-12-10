import { randomUUID } from "node:crypto";
import { SLUG_RE } from "../address.ts";
import type {
	LaneActiveClaimInfo,
	LaneBlockedTaskInfo,
	LaneClaimContext,
	LaneClaimStatus,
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
	isOwnerAlive?: (ownerId: string) => boolean;
	onEvent?: (ev: ServerEvents["lane"]) => void;
	onRoomNotice?: (roomSlug: string, text: string) => void;
	onPinContract?: (
		roomSlug: string,
		body: string,
		title: string,
		caller: { id?: string | null; name?: string | null },
	) => void;
}

function normalizeFilePath(p: string): string {
	return p.trim().replace(/^\.\//, "").replace(/\/+/g, "/");
}

/**
 * Finds active (pending/claimed) tasks with overlapping owned files that lack
 * any dependency path enforcing sequential execution.
 */
export function detectParallelFileOverlaps(tasks: LaneTaskInfo[]): string[] {
	const active = tasks.filter(
		(t) =>
			(t.status === "pending" || t.status === "claimed") && t.files.length > 0,
	);
	if (active.length < 2) return [];
	const depsById = new Map(tasks.map((t) => [t.id, t.deps]));
	const memo = new Map<string, Set<string>>();
	const ancestors = (id: string): Set<string> => {
		const hit = memo.get(id);
		if (hit) return hit;
		const out = new Set<string>();
		memo.set(id, out);
		for (const d of depsById.get(id) ?? []) {
			out.add(d);
			for (const anc of ancestors(d)) out.add(anc);
		}
		return out;
	};
	const warnings: string[] = [];
	const seen = new Set<string>();
	for (let i = 0; i < active.length; i++) {
		const a = active[i]!;
		const ancA = ancestors(a.id);
		const filesA = a.files.map(normalizeFilePath);
		for (let j = i + 1; j < active.length; j++) {
			const b = active[j]!;
			const ancB = ancestors(b.id);
			if (ancA.has(b.id) || ancB.has(a.id)) continue;
			for (const fa of filesA) {
				if (b.files.some((fb) => normalizeFilePath(fb) === fa)) {
					const key = `${a.id}:${b.id}:${fa}`;
					if (!seen.has(key)) {
						seen.add(key);
						warnings.push(
							`Parallel tasks "${a.id}" and "${b.id}" both declare "${fa}" without a dependency edge.`,
						);
					}
				}
			}
		}
	}
	return warnings;
}

export class LanesService {
	private readonly store: Store;
	private readonly now: () => number;
	private readonly isOwnerAlive?: (ownerId: string) => boolean;
	private readonly onEvent?: (ev: ServerEvents["lane"]) => void;
	private readonly onRoomNotice?: (roomSlug: string, text: string) => void;
	private readonly onPinContract?: LanesOptions["onPinContract"];

	constructor(opts: LanesOptions) {
		this.store = opts.store;
		this.now = opts.now ?? Date.now;
		this.isOwnerAlive = opts.isOwnerAlive;
		this.onEvent = opts.onEvent;
		this.onRoomNotice = opts.onRoomNotice;
		this.onPinContract = opts.onPinContract;
	}

	/** Summarizes readiness & terminal completion (excluding cancelled tasks). */
	laneWaitState(slug: string): { readyCount: number; terminal: boolean } {
		const clean = slug.trim().toLowerCase();
		const tasks = this.store.listLaneTasks(clean);
		const active = tasks.filter((t) => t.status !== "cancelled");
		if (active.length === 0) return { readyCount: 0, terminal: false };
		const doneIds = new Set(
			tasks.filter((t) => t.status === "done").map((t) => t.id),
		);
		let pending = 0;
		let claimed = 0;
		let readyCount = 0;
		for (const t of active) {
			if (t.status === "claimed") claimed++;
			else if (t.status === "pending") {
				pending++;
				if (t.deps.every((d) => doneIds.has(d))) readyCount++;
			}
		}
		return { readyCount, terminal: pending === 0 && claimed === 0 };
	}

	/** Auto-requeues or fails tasks held by an agent that disconnected/died. */
	reclaimOwner(
		ownerId: string,
		reason = "disconnected / gone",
		now = this.now(),
	) {
		const reclaimed = this.store.reclaimTasksForOwner(ownerId, now, reason);
		if (reclaimed.length === 0) return reclaimed;
		const seenSlugs = new Set<string>();
		for (const t of reclaimed) {
			seenSlugs.add(t.laneSlug);
			this.onEvent?.({ slug: t.laneSlug, action: "task", taskId: t.id });
			const lane = this.store.getLane(t.laneSlug);
			if (lane?.roomSlug) {
				const who = t.ownerName ?? ownerId;
				const msg =
					t.status === "pending"
						? `[lane:${lane.slug}] Auto-requeued ${t.id} (${t.title}): claimer ${who} ${reason}.`
						: `[lane:${lane.slug}] Failed ${t.id} (${t.title}) after max attempts: claimer ${who} ${reason}.`;
				this.onRoomNotice?.(lane.roomSlug, msg);
			}
		}
		return reclaimed;
	}

	/** Checks claimed leases against live agent state and reclaims dead owners. */
	reclaimDeadOwners(laneSlug?: string, now = this.now()) {
		if (!this.isOwnerAlive) return [];
		const claimed = this.store.listClaimedLaneTasks(laneSlug);
		const deadOwners = new Set<string>();
		for (const t of claimed) {
			if (
				t.ownerId &&
				t.ownerId !== "operator" &&
				!t.ownerId.startsWith("user:") &&
				!this.isOwnerAlive(t.ownerId)
			) {
				deadOwners.add(t.ownerId);
			}
		}
		const reclaimed: ReturnType<LanesService["reclaimOwner"]> = [];
		for (const ownerId of deadOwners) {
			reclaimed.push(
				...this.reclaimOwner(ownerId, "is gone / disconnected", now),
			);
		}
		return reclaimed;
	}

	list(opts: { includeArchived?: boolean } = {}): LaneSummary[] {
		return this.store.listLanes(opts);
	}

	get(slug: string): LaneDetail | null {
		const clean = slug.trim().toLowerCase();
		const lane = this.store.getLane(clean);
		if (!lane) return null;
		const tasks = this.store.listLaneTasks(clean);
		const warnings = detectParallelFileOverlaps(tasks);
		return warnings.length ? { lane, tasks, warnings } : { lane, tasks };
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
		const contract = params.contract?.trim() || null;
		const roomSlug =
			params.roomSlug?.trim().toLowerCase() || (contract ? slug : null);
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
		if (contract && roomSlug) {
			this.onPinContract?.(roomSlug, contract, title, caller);
		}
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
		this.reclaimDeadOwners(clean);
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

	claimWithContext(
		slug: string,
		owner: { id: string; name: string },
		opts: { leaseSec?: number; allowMissing?: boolean } = {},
	): { task: LaneTaskInfo | null; context: LaneClaimContext | null } {
		const clean = slug.trim().toLowerCase();
		const existingLane = this.store.getLane(clean);
		if (!existingLane) {
			if (!opts.allowMissing) {
				throw new RpcError("not_found", `No lane lane:${clean}.`);
			}
			return {
				task: null,
				context: {
					goal: null,
					roomSlug: null,
					counts: {
						total: 0,
						pending: 0,
						claimed: 0,
						done: 0,
						failed: 0,
						cancelled: 0,
						ready: 0,
						blocked: 0,
					},
					laneStatus: "not_created",
					activeClaims: [],
					blockedTasks: [],
					pinnedContract: [],
					depResults: [],
				},
			};
		}
		const task = this.claim(clean, owner, opts);
		const lane = this.store.getLane(clean);
		if (!lane) return { task, context: null };
		const ts = this.now();
		const tasks = this.store.listLaneTasks(clean);
		const activeTasks = tasks.filter((t) => t.status !== "cancelled");
		const doneIds = new Set(
			tasks.filter((t) => t.status === "done").map((t) => t.id),
		);
		let ready = 0;
		const blockedTasks: LaneBlockedTaskInfo[] = [];
		const activeClaims: LaneActiveClaimInfo[] = [];
		for (const t of activeTasks) {
			if (t.status === "claimed") {
				activeClaims.push({
					taskId: t.id,
					title: t.title,
					ownerId: t.ownerId,
					ownerName: t.ownerName,
					claimedAt: t.updatedAt,
					heartbeatAgeSec: Math.max(0, Math.round((ts - t.updatedAt) / 1000)),
					ownerAlive: t.ownerId
						? (this.isOwnerAlive?.(t.ownerId) ?? true)
						: false,
				});
			} else if (t.status === "pending") {
				const missingDeps = t.deps.filter((d) => !doneIds.has(d));
				if (missingDeps.length === 0) ready++;
				else {
					blockedTasks.push({
						taskId: t.id,
						title: t.title,
						waitingOnDeps: missingDeps,
					});
				}
			}
		}
		let laneStatus: LaneClaimStatus;
		if (task) laneStatus = "claimed";
		else if (activeTasks.length === 0) laneStatus = "empty";
		else if (lane.counts.pending === 0 && lane.counts.claimed === 0)
			laneStatus = "completed";
		else if (blockedTasks.length > 0 && lane.counts.claimed === 0)
			laneStatus = "dependency_blocked";
		else laneStatus = "all_claimed";

		const pinnedContract =
			task && lane.roomSlug
				? this.store
						.listRoomMessages(lane.roomSlug, { pinnedOnly: true, limit: 10 })
						.map((m) => m.body.trim().slice(0, 8000))
						.filter(Boolean)
				: [];
		const depResults = task
			? task.deps
					.map((depId) => this.store.getLaneTask(depId))
					.filter((dep): dep is LaneTaskInfo =>
						Boolean(dep && dep.status === "done"),
					)
					.map((dep) => ({
						id: dep.id,
						title: dep.title,
						result: dep.result,
					}))
			: [];
		return {
			task,
			context: {
				goal: lane.goal,
				roomSlug: lane.roomSlug,
				counts: { ...lane.counts, ready, blocked: blockedTasks.length },
				laneStatus,
				activeClaims,
				blockedTasks,
				pinnedContract,
				depResults,
			},
		};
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
		meta?: { commitSha?: string | null; branch?: string | null },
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
		const gitTags = [
			meta?.branch?.trim() ? `branch=${meta.branch.trim()}` : "",
			meta?.commitSha?.trim() ? `commit=${meta.commitSha.trim()}` : "",
		].filter(Boolean);
		const trimmedResult = result?.trim() ?? "";
		const formattedResult =
			gitTags.length > 0
				? `${trimmedResult ? `${trimmedResult} ` : ""}[${gitTags.join(" ")}]`
				: trimmedResult;
		const updated = this.store.completeLaneTask(
			taskId,
			formattedResult.slice(0, 8000) || null,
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

	completeWithResult(
		taskId: string,
		ownerId: string | null,
		result?: string | null,
		opts: {
			claimNext?: boolean;
			ownerName?: string;
			leaseSec?: number;
			commitSha?: string | null;
			branch?: string | null;
		} = {},
	): {
		task: LaneTaskInfo;
		counts: LaneSummary["counts"] | null;
		readyCount: number;
		nextClaim?: { task: LaneTaskInfo | null; context: LaneClaimContext | null };
	} {
		const updated = this.complete(taskId, ownerId, result, {
			commitSha: opts.commitSha,
			branch: opts.branch,
		});
		const detail = this.get(updated.laneSlug);
		const doneIds = new Set(
			(detail?.tasks ?? []).filter((t) => t.status === "done").map((t) => t.id),
		);
		const readyCount = (detail?.tasks ?? []).filter(
			(t) =>
				t.status === "pending" && t.deps.every((depId) => doneIds.has(depId)),
		).length;
		const nextClaim = opts.claimNext
			? this.claimWithContext(
					updated.laneSlug,
					{ id: ownerId ?? "operator", name: opts.ownerName ?? "worker" },
					{ leaseSec: opts.leaseSec },
				)
			: undefined;
		return {
			task: updated,
			counts: detail?.lane.counts ?? null,
			readyCount,
			...(nextClaim ? { nextClaim } : {}),
		};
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
		this.reclaimDeadOwners(undefined, now);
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
