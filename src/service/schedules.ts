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
import { fail } from "../rpc.ts";
import type { Store } from "../store.ts";
import { nextCronRun, validateCronExpr } from "./cron.ts";
import { defined } from "./util.ts";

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

	constructor(opts: SchedulesOptions) {
		this.store = opts.store;
		this.now = opts.now ?? Date.now;
		this.execute = opts.execute;
		this.onEvent = opts.onEvent;
	}

	list(): ScheduleInfo[] {
		return this.store.listSchedules();
	}

	get(id: string): ScheduleInfo | null {
		return this.store.getSchedule(id);
	}

	private requireSchedule(id: string): ScheduleInfo {
		const s = this.store.getSchedule(id);
		if (!s) fail("not_found", `No schedule ${id}.`);
		return s;
	}

	runs(id: string, limit = 25): ScheduleRunInfo[] {
		this.requireSchedule(id);
		return this.store.listScheduleRuns(id, limit);
	}

	create(
		params: ScheduleCreateParams,
		caller: { id?: string | null } = {},
	): ScheduleInfo {
		const name = params.name.trim();
		if (!name) fail("bad_request", "Schedule name is required.");
		const target = validateTarget(params.target);
		const prompt = validatePrompt(params.prompt, target);
		const ts = this.now();
		let expr: string | null = null;
		let intervalSec: number | null = null;
		let nextRunAt: number;
		if (params.kind === "cron") {
			if (!params.expr?.trim())
				fail("bad_request", "Cron schedule requires expr.");
			expr = params.expr.trim();
			validateCronExpr(expr);
			nextRunAt = nextCronRun(expr, ts);
		} else {
			intervalSec = parseHeartbeatSec(params.intervalSec ?? 0);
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
			prompt,
			skipIfBusy: params.skipIfBusy ?? true,
			nextRunAt,
			createdBy: caller.id ?? null,
			now: ts,
		});
		this.onEvent?.({ id: created.id, action: "created" });
		return created;
	}

	update(id: string, patch: ScheduleUpdateParams): ScheduleInfo {
		const cur = this.requireSchedule(id);
		const ts = this.now();
		let nextRunAt = cur.nextRunAt;
		let expr = cur.expr;
		let intervalSec = cur.intervalSec;
		if (patch.expr !== undefined && cur.kind === "cron") {
			if (!patch.expr?.trim())
				fail("bad_request", "Cron expr cannot be empty.");
			expr = patch.expr.trim();
			validateCronExpr(expr);
			if (cur.status === "active") nextRunAt = nextCronRun(expr, ts);
		}
		if (patch.intervalSec !== undefined && cur.kind === "heartbeat") {
			intervalSec = parseHeartbeatSec(patch.intervalSec);
			if (cur.status === "active") nextRunAt = ts + intervalSec * 1000;
		}
		const target =
			patch.target !== undefined ? validateTarget(patch.target) : cur.target;
		const updated = this.store.updateSchedule(
			id,
			{
				...defined({
					name:
						patch.name !== undefined
							? patch.name.trim().slice(0, 120) || cur.name
							: undefined,
					prompt:
						patch.prompt !== undefined
							? validatePrompt(patch.prompt, target)
							: undefined,
					skipIfBusy: patch.skipIfBusy,
				}),
				expr,
				intervalSec,
				target,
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
		if (!updated) fail("not_found", `No schedule ${id}.`);
		this.onEvent?.({ id: updated.id, action: "paused" });
		return updated;
	}

	resume(id: string): ScheduleInfo {
		const cur = this.requireSchedule(id);
		const ts = this.now();
		const updated = this.store.updateSchedule(
			id,
			{ status: "active", nextRunAt: computeNext(cur, ts) },
			ts,
		)!;
		this.onEvent?.({ id: updated.id, action: "resumed" });
		return updated;
	}

	delete(id: string): void {
		if (!this.store.deleteSchedule(id)) fail("not_found", `No schedule ${id}.`);
		this.onEvent?.({ id, action: "deleted" });
	}

	async trigger(id: string, at = this.now()): Promise<ScheduleRunInfo> {
		return await this.runSchedule(this.requireSchedule(id), at, false);
	}

	async tick(at = this.now()): Promise<ScheduleRunInfo[]> {
		// Start all of them before the first await, so that no run uses a row
		// that changed while another run was in progress.
		return await Promise.all(
			this.store.listDueSchedules(at).map((s) => this.runSchedule(s, at, true)),
		);
	}

	private async runSchedule(
		s: ScheduleInfo,
		at: number,
		advanceNext: boolean,
	): Promise<ScheduleRunInfo> {
		const runId = `sr_${randomUUID().slice(0, 10)}`;
		if (advanceNext && s.status === "active") {
			this.store.updateSchedule(s.id, { nextRunAt: computeNext(s, at) }, at);
		}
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
		const run = {
			id: runId,
			scheduleId: s.id,
			startedAt: at,
			finishedAt: finished,
			status,
			detail,
		};
		if (!this.store.getSchedule(s.id)) {
			return run;
		}
		this.store.updateSchedule(
			s.id,
			{
				lastRunAt: at,
				lastStatus: status,
				lastError: status === "error" ? detail : null,
			},
			finished,
		);
		const recorded = this.store.recordScheduleRun(run);
		this.onEvent?.({ id: s.id, action: "ran", status });
		return recorded;
	}
}

//@ verify
//@ ensures kind !== "cron" ==> \result === null
//@ ensures kind === "cron" && expr !== null && expr !== "" ==> \result === expr
function scheduleCron(
	kind: ScheduleInfo["kind"],
	expr: string | null,
): string | null {
	return kind === "cron" && expr !== null && expr !== "" ? expr : null;
}

//@ verify
//@ requires Number.isSafeInteger(afterMs) && -8640000000000000 <= afterMs && afterMs <= 8640000000000000
//@ requires Number.isSafeInteger(seconds) && 10 <= seconds && seconds <= 86400
//@ ensures \result >= afterMs + 10000
function intervalDue(afterMs: number, seconds: number): number {
	return afterMs + seconds * 1000;
}

function computeNext(s: ScheduleInfo, afterMs: number): number {
	const expr = scheduleCron(s.kind, s.expr);
	if (expr !== null) return nextCronRun(expr, afterMs);
	const seconds = s.intervalSec ?? 60;
	if (
		!Number.isSafeInteger(afterMs) ||
		Math.abs(afterMs) > 8_640_000_000_000_000
	) {
		fail(
			"bad_request",
			"The schedule clock is outside the supported date range.",
		);
	}
	if (!Number.isSafeInteger(seconds) || seconds < 10 || seconds > 86_400)
		fail(
			"bad_request",
			"Schedule interval must be between 10 and 86400 seconds.",
		);
	return intervalDue(afterMs, seconds);
}

function parseHeartbeatSec(raw: unknown): number {
	const sec = Number(raw);
	if (!Number.isFinite(sec) || sec < 10 || sec > 86_400) {
		fail(
			"bad_request",
			"Heartbeat intervalSec must be between 10 and 86400 seconds.",
		);
	}
	return Math.round(sec);
}

function validatePrompt(raw: string, target: string): string {
	const prompt = raw.trim();
	if (
		!prompt &&
		!target.startsWith("workflow:") &&
		!target.startsWith("lane:")
	) {
		fail("bad_request", "Schedule prompt is required.");
	}
	return (prompt || `Execute ${target}`).slice(0, 8000);
}

function validateTarget(raw: string): string {
	const t = raw.trim();
	if (t.startsWith("workflow:")) {
		const name = t.slice(9).trim().toLowerCase();
		if (!SLUG_RE.test(name)) {
			fail(
				"bad_request",
				`Invalid workflow target "${raw}": use workflow:<slug>.`,
			);
		}
		return `workflow:${name}`;
	}
	const addr = parseAddress(t);
	if (addr.kind === "operator" || addr.kind === "schedule") {
		fail(
			"bad_request",
			`Schedule target cannot be "${addr.kind}": use agent:<id>, select:<terms>, room:<slug>, lane:<slug>, or workflow:<name>.`,
		);
	}
	return t;
}
