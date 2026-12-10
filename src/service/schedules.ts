import { randomUUID } from "node:crypto";
import { parseAddress, SLUG_RE } from "../address.ts";
import type {
	ScheduleCreateParams,
	ScheduleInfo,
	ScheduleRunInfo,
	ScheduleRunStatus,
	ScheduleUpdateParams,
	ServerEvents,
} from "../http/wire.ts";
import { RpcError } from "../rpc.ts";
import type { Store } from "../store.ts";
import { nextCronRun, validateCronExpr } from "./cron.ts";

/**
 * Cron schedules & session heartbeats (`schedule:<id>`). Runs periodic checks
 * or prompts targeting `agent:*`, `select:*`, `room:*`, `lane:*`, or
 * `workflow:*`, with `skipIfBusy` protection on live agent heartbeats.
 */

export interface ScheduleExecutionResult {
	status: ScheduleRunStatus;
	detail?: string | null;
}

export interface SchedulesOptions {
	store: Store;
	now?: () => number;
	execute: (s: ScheduleInfo) => Promise<ScheduleExecutionResult>;
	onEvent?: (ev: ServerEvents["schedule"]) => void;
}

export class SchedulesService {
	private readonly store: Store;
	private readonly now: () => number;
	private readonly execute: (
		s: ScheduleInfo,
	) => Promise<ScheduleExecutionResult>;
	private readonly onEvent?: (ev: ServerEvents["schedule"]) => void;
	private readonly inFlight = new Set<string>();
	private timer: ReturnType<typeof setInterval> | null = null;
	private ticking = false;

	constructor(opts: SchedulesOptions) {
		this.store = opts.store;
		this.now = opts.now ?? Date.now;
		this.execute = opts.execute;
		this.onEvent = opts.onEvent;
	}

	start(intervalMs = 5000): void {
		if (this.timer) return;
		this.timer = setInterval(() => {
			void this.tick();
		}, intervalMs);
		this.timer.unref?.();
	}

	stop(): void {
		if (!this.timer) return;
		clearInterval(this.timer);
		this.timer = null;
	}

	list(): ScheduleInfo[] {
		return this.store.listSchedules();
	}

	get(id: string): ScheduleInfo | null {
		return this.store.getSchedule(id);
	}

	runs(id: string, limit = 25): ScheduleRunInfo[] {
		if (!this.store.getSchedule(id)) {
			throw new RpcError("not_found", `No schedule ${id}.`);
		}
		return this.store.listScheduleRuns(id, limit);
	}

	create(
		params: ScheduleCreateParams,
		caller: { id?: string | null } = {},
	): ScheduleInfo {
		const name = params.name.trim();
		if (!name) throw new RpcError("bad_request", "Schedule name is required.");
		const target = validateTarget(params.target);
		const prompt = params.prompt.trim();
		if (
			!prompt &&
			!target.startsWith("workflow:") &&
			!target.startsWith("lane:")
		) {
			throw new RpcError("bad_request", "Schedule prompt is required.");
		}
		const ts = this.now();
		let expr: string | null = null;
		let intervalSec: number | null = null;
		let nextRunAt: number;
		if (params.kind === "cron") {
			if (!params.expr?.trim()) {
				throw new RpcError("bad_request", "Cron schedule requires expr.");
			}
			expr = params.expr.trim();
			validateCronExpr(expr);
			nextRunAt = nextCronRun(expr, ts);
		} else {
			const rawSec = Number(params.intervalSec ?? 0);
			if (!Number.isFinite(rawSec) || rawSec < 10 || rawSec > 86_400) {
				throw new RpcError(
					"bad_request",
					"Heartbeat intervalSec must be between 10 and 86400 seconds.",
				);
			}
			intervalSec = Math.round(rawSec);
			nextRunAt = ts + intervalSec * 1000;
		}
		const id = `sched_${randomUUID().slice(0, 8)}`;
		const created = this.store.createSchedule({
			id,
			name: name.slice(0, 120),
			kind: params.kind,
			expr,
			intervalSec,
			target,
			prompt: (prompt || `Execute ${target}`).slice(0, 8000),
			skipIfBusy: params.skipIfBusy ?? true,
			nextRunAt,
			createdBy: caller.id ?? null,
			now: ts,
		});
		this.onEvent?.({ id: created.id, action: "created" });
		return created;
	}

	update(id: string, patch: ScheduleUpdateParams): ScheduleInfo {
		const cur = this.store.getSchedule(id);
		if (!cur) throw new RpcError("not_found", `No schedule ${id}.`);
		const ts = this.now();
		let nextRunAt = cur.nextRunAt;
		let expr = cur.expr;
		let intervalSec = cur.intervalSec;
		if (patch.expr !== undefined && cur.kind === "cron") {
			if (!patch.expr?.trim())
				throw new RpcError("bad_request", "Cron expr cannot be empty.");
			expr = patch.expr.trim();
			validateCronExpr(expr);
			if (cur.status === "active") nextRunAt = nextCronRun(expr, ts);
		}
		if (patch.intervalSec !== undefined && cur.kind === "heartbeat") {
			const sec = Number(patch.intervalSec);
			if (!Number.isFinite(sec) || sec < 10 || sec > 86_400) {
				throw new RpcError(
					"bad_request",
					"Heartbeat intervalSec must be between 10 and 86400 seconds.",
				);
			}
			intervalSec = Math.round(sec);
			if (cur.status === "active") nextRunAt = ts + intervalSec * 1000;
		}
		const target =
			patch.target !== undefined ? validateTarget(patch.target) : cur.target;
		const updated = this.store.updateSchedule(
			id,
			{
				...(patch.name !== undefined
					? { name: patch.name.trim().slice(0, 120) || cur.name }
					: {}),
				expr,
				intervalSec,
				target,
				...(patch.prompt !== undefined
					? { prompt: patch.prompt.trim().slice(0, 8000) }
					: {}),
				...(patch.skipIfBusy !== undefined
					? { skipIfBusy: patch.skipIfBusy }
					: {}),
				nextRunAt,
			},
			ts,
		)!;
		this.onEvent?.({ id: updated.id, action: "updated" });
		return updated;
	}

	pause(id: string): ScheduleInfo {
		const updated = this.store.updateSchedule(
			id,
			{ status: "paused", nextRunAt: null },
			this.now(),
		);
		if (!updated) throw new RpcError("not_found", `No schedule ${id}.`);
		this.onEvent?.({ id: updated.id, action: "paused" });
		return updated;
	}

	resume(id: string): ScheduleInfo {
		const cur = this.store.getSchedule(id);
		if (!cur) throw new RpcError("not_found", `No schedule ${id}.`);
		const ts = this.now();
		const nextRunAt = computeNext(cur, ts);
		const updated = this.store.updateSchedule(
			id,
			{ status: "active", nextRunAt },
			ts,
		)!;
		this.onEvent?.({ id: updated.id, action: "resumed" });
		return updated;
	}

	delete(id: string): void {
		if (!this.store.deleteSchedule(id)) {
			throw new RpcError("not_found", `No schedule ${id}.`);
		}
		this.onEvent?.({ id, action: "deleted" });
	}

	async trigger(id: string, at = this.now()): Promise<ScheduleRunInfo> {
		const s = this.store.getSchedule(id);
		if (!s) throw new RpcError("not_found", `No schedule ${id}.`);
		return await this.runSchedule(s, at, false);
	}

	async tick(at = this.now()): Promise<ScheduleRunInfo[]> {
		if (this.ticking) return [];
		this.ticking = true;
		try {
			const due = this.store.listDueSchedules(at);
			const runs: ScheduleRunInfo[] = [];
			for (const s of due) {
				runs.push(await this.runSchedule(s, at, true));
			}
			return runs;
		} finally {
			this.ticking = false;
		}
	}

	private async runSchedule(
		s: ScheduleInfo,
		at: number,
		advanceNext: boolean,
	): Promise<ScheduleRunInfo> {
		const runId = `sr_${randomUUID().slice(0, 10)}`;
		if (this.inFlight.has(s.id)) {
			return this.store.recordScheduleRun({
				id: runId,
				scheduleId: s.id,
				startedAt: at,
				finishedAt: at,
				status: "skipped",
				detail: "Previous run still in flight",
			});
		}
		this.inFlight.add(s.id);
		if (advanceNext && s.status === "active") {
			this.store.updateSchedule(s.id, { nextRunAt: computeNext(s, at) }, at);
		}
		let status: ScheduleRunStatus = "ok";
		let detail: string | null = null;
		try {
			const res = await this.execute(s);
			status = res.status;
			detail = res.detail?.slice(0, 1000) ?? null;
		} catch (e) {
			status = "error";
			detail = (e instanceof Error ? e.message : String(e)).slice(0, 1000);
		} finally {
			this.inFlight.delete(s.id);
		}
		const finished = this.now();
		this.store.updateSchedule(
			s.id,
			{
				lastRunAt: at,
				lastStatus: status,
				lastError: status === "error" ? detail : null,
			},
			finished,
		);
		const run = this.store.recordScheduleRun({
			id: runId,
			scheduleId: s.id,
			startedAt: at,
			finishedAt: finished,
			status,
			detail,
		});
		this.onEvent?.({ id: s.id, action: "ran", status });
		return run;
	}
}

function computeNext(s: ScheduleInfo, afterMs: number): number {
	if (s.kind === "cron" && s.expr) return nextCronRun(s.expr, afterMs);
	const sec = Math.max(s.intervalSec ?? 60, 10);
	return afterMs + sec * 1000;
}

function validateTarget(raw: string): string {
	const t = raw.trim();
	if (t.startsWith("workflow:")) {
		const name = t.slice(9).trim().toLowerCase();
		if (!SLUG_RE.test(name)) {
			throw new RpcError(
				"bad_request",
				`Invalid workflow target "${raw}": use workflow:<slug>.`,
			);
		}
		return `workflow:${name}`;
	}
	const addr = parseAddress(t);
	if (addr.kind === "operator" || addr.kind === "schedule") {
		throw new RpcError(
			"bad_request",
			`Schedule target cannot be "${addr.kind}": use agent:<id>, select:<terms>, room:<slug>, lane:<slug>, or workflow:<name>.`,
		);
	}
	return t;
}
