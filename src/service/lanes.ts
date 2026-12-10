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
import { fail } from "../rpc.ts";
import type { Store } from "../store.ts";
import { clampInt } from "./util.ts";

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

const normalizeFilePath = (p: string) =>
	p.trim().replace(/^\.\//, "").replace(/\/+/g, "/");

const clampLeaseSec = (sec = DEFAULT_LEASE_SEC) =>
	Math.min(Math.max(Math.round(sec), MIN_LEASE_SEC), MAX_LEASE_SEC);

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
	private readonly opts: LanesOptions;
	private readonly store: Store;
	private readonly now: () => number;

	constructor(opts: LanesOptions) {
		this.opts = opts;
		this.store = opts.store;
		this.now = opts.now ?? Date.now;
	}

	private emitTask(task: LaneTaskInfo) {
		this.opts.onEvent?.({
			slug: task.laneSlug,
			action: "task",
			taskId: task.id,
		});
	}

	private requireOwnedTask(
		taskId: string,
		ownerId: string | null,
		requireClaimed = false,
	): LaneTaskInfo {
		const task = this.store.getLaneTask(taskId);
		if (!task) fail("not_found", `No task ${taskId}.`);
		if (requireClaimed && task.status !== "claimed")
			fail(
				"conflict",
				`Task ${taskId} is ${task.status} and cannot be heartbeated.`,
			);
		if (
			ownerId &&
			task.status === "claimed" &&
			task.ownerId &&
			task.ownerId !== ownerId
		)
			fail(
				"forbidden",
				`Task ${taskId} is claimed by ${task.ownerName ?? task.ownerId}.`,
			);
		if (
			!requireClaimed &&
			task.status !== "claimed" &&
			task.status !== "pending"
		)
			fail("conflict", `Task ${taskId} is already ${task.status}.`);
		return task;
	}

	private requireLane(slug: string) {
		const clean = slug.trim().toLowerCase();
		if (!this.store.getLane(clean)) fail("not_found", `No lane lane:${clean}.`);
		return clean;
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
			this.opts.onEvent?.({ slug: t.laneSlug, action: "task", taskId: t.id });
			const lane = this.store.getLane(t.laneSlug);
			if (lane?.roomSlug) {
				const who = t.ownerName ?? ownerId;
				const msg =
					t.status === "pending"
						? `[lane:${lane.slug}] Auto-requeued ${t.id} (${t.title}): claimer ${who} ${reason}.`
						: `[lane:${lane.slug}] Failed ${t.id} (${t.title}) after max attempts: claimer ${who} ${reason}.`;
				this.opts.onRoomNotice?.(lane.roomSlug, msg);
			}
		}
		return reclaimed;
	}

	/** Checks claimed leases against live agent state and reclaims dead owners. */
	reclaimDeadOwners(laneSlug?: string, now = this.now()) {
		if (!this.opts.isOwnerAlive) return [];
		const claimed = this.store.listClaimedLaneTasks(laneSlug);
		const deadOwners = new Set<string>();
		for (const t of claimed) {
			if (
				t.ownerId &&
				t.ownerId !== "operator" &&
				!t.ownerId.startsWith("user:") &&
				!this.opts.isOwnerAlive(t.ownerId)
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
		if (!SLUG_RE.test(slug))
			fail(
				"bad_request",
				`Invalid lane slug "${params.slug}": use lowercase letters, digits, hyphens, or underscores.`,
			);
		const title = params.title.trim();
		if (!title) fail("bad_request", "Lane title is required.");
		if (this.store.getLane(slug))
			fail("conflict", `Lane lane:${slug} already exists.`);
		const contract = params.contract?.trim() || null;
		const roomSlug =
			params.roomSlug?.trim().toLowerCase() || (contract ? slug : null);
		if (roomSlug && !SLUG_RE.test(roomSlug))
			fail("bad_request", `Invalid linked room slug "${params.roomSlug}".`);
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
			for (const item of staged)
				this.store.addLaneTask({ ...item, laneSlug: slug, now: ts });
		});
		if (contract && roomSlug)
			this.opts.onPinContract?.(roomSlug, contract, title, caller);
		this.opts.onEvent?.({ slug, action: "created" });
		return this.get(slug)!;
	}

	addTasks(slug: string, inputs: LaneTaskInput[]): LaneDetail {
		const clean = this.requireLane(slug);
		if (!inputs.length) fail("bad_request", "Provide at least one task.");
		const staged = this.prepareTaskBatch(
			this.store.listLaneTasks(clean),
			inputs,
		);
		const ts = this.now();
		this.store.transaction(() => {
			for (const item of staged)
				this.store.addLaneTask({ ...item, laneSlug: clean, now: ts });
		});
		this.opts.onEvent?.({
			slug: clean,
			action: "updated",
			taskId: staged.at(-1)?.id,
		});
		return this.get(clean)!;
	}

	claim(
		slug: string,
		owner: { id: string; name: string },
		opts: { leaseSec?: number } = {},
	): LaneTaskInfo | null {
		const clean = this.requireLane(slug);
		this.reclaimDeadOwners(clean);
		const task = this.store.claimNextLaneTask({
			laneSlug: clean,
			ownerId: owner.id,
			ownerName: owner.name,
			leaseMs: clampLeaseSec(opts.leaseSec) * 1000,
			now: this.now(),
		});
		if (task) this.emitTask(task);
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
				fail("not_found", `No lane lane:${clean}.`);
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
						? (this.opts.isOwnerAlive?.(t.ownerId) ?? true)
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
		this.requireOwnedTask(taskId, ownerId, true);
		const ts = this.now();
		const updated = this.store.heartbeatLaneTask(
			taskId,
			ts + clampLeaseSec(leaseSec) * 1000,
			ts,
		);
		if (!updated) fail("conflict", `Task ${taskId} changed.`);
		this.emitTask(updated);
		return updated;
	}

	complete(
		taskId: string,
		ownerId: string | null,
		result?: string | null,
		meta?: { commitSha?: string | null; branch?: string | null },
	): LaneTaskInfo {
		this.requireOwnedTask(taskId, ownerId);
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
		if (!updated) fail("conflict", `Could not complete ${taskId}.`);
		this.emitTask(updated);
		const detail = this.store.getLane(updated.laneSlug);
		if (detail?.roomSlug) {
			const remaining = detail.counts.pending + detail.counts.claimed;
			this.opts.onRoomNotice?.(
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
		this.requireOwnedTask(taskId, ownerId);
		const updated = this.store.failLaneTask(
			taskId,
			error?.trim().slice(0, 2000) || "failed",
			this.now(),
		);
		if (!updated) fail("conflict", `Could not fail ${taskId}.`);
		this.emitTask(updated);
		if (updated.status === "failed") {
			const lane = this.store.getLane(updated.laneSlug);
			if (lane?.roomSlug) {
				this.opts.onRoomNotice?.(
					lane.roomSlug,
					`[lane:${lane.slug}] Task ${updated.id} failed after ${updated.attempts} attempt(s): ${updated.error ?? "unknown error"}`,
				);
			}
		}
		return updated;
	}

	requeue(taskId: string): LaneTaskInfo {
		const updated = this.store.requeueLaneTask(taskId, this.now());
		if (!updated) fail("not_found", `No task ${taskId}.`);
		this.emitTask(updated);
		return updated;
	}

	cancel(taskId: string): LaneTaskInfo {
		const existing = this.store.getLaneTask(taskId);
		if (!existing) fail("not_found", `No task ${taskId}.`);
		const updated = this.store.cancelLaneTask(taskId, this.now());
		if (!updated)
			fail("conflict", `Task ${taskId} is already ${existing.status}.`);
		this.emitTask(updated);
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
		for (const slug of touched)
			this.opts.onEvent?.({ slug, action: "updated" });
		return res;
	}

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
			if (!title) fail("bad_request", "Every lane task requires a title.");
			const id = raw.id?.trim() || `t_${randomUUID().slice(0, 8)}`;
			if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(id))
				fail("bad_request", `Invalid task id "${id}".`);
			if (knownIds.has(id)) fail("conflict", `Duplicate task id "${id}".`);
			knownIds.add(id);
			return {
				id,
				title: title.slice(0, 240),
				description: raw.description?.trim().slice(0, 8000) || null,
				priority: clampInt(raw.priority, 0, -100, 100),
				deps: [
					...new Set((raw.deps ?? []).map((d) => d.trim()).filter(Boolean)),
				],
				files: [
					...new Set((raw.files ?? []).map((f) => f.trim()).filter(Boolean)),
				].slice(0, 64),
				maxAttempts: clampInt(raw.maxAttempts, 3, 1, 20),
			};
		});

		const graph = new Map<string, string[]>();
		for (const t of existing) graph.set(t.id, t.deps);
		for (const t of batch) graph.set(t.id, t.deps);

		for (const t of batch) {
			for (const dep of t.deps) {
				if (dep === t.id)
					fail("bad_request", `Task "${t.id}" cannot depend on itself.`);
				if (!graph.has(dep))
					fail(
						"bad_request",
						`Task "${t.id}" depends on unknown task "${dep}".`,
					);
			}
		}

		const state = new Map<string, 1 | 2>();
		const visit = (id: string): void => {
			const s = state.get(id);
			if (s === 2) return;
			if (s === 1)
				fail(
					"bad_request",
					`Dependency cycle detected involving task "${id}".`,
				);
			state.set(id, 1);
			for (const dep of graph.get(id) ?? []) visit(dep);
			state.set(id, 2);
		};
		for (const id of graph.keys()) visit(id);
		return batch;
	}
}
