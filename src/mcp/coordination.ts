import {
	laneDetailText,
	lanesText,
	scheduleRunsText,
	schedulesText,
	workflowsText,
} from "../format.ts";
import type {
	LaneClaimContext,
	LaneDetail,
	LaneSummary,
	LaneTaskInfo,
	LaneTaskInput,
	RoomMessageInfo,
	ScheduleInfo,
	ScheduleRunInfo,
	WatcherFilter,
	WatcherInfo,
	WatcherRunInfo,
	WorkflowInfo,
	WorkflowRunInfo,
} from "../http/wire.ts";
import { schema as $ } from "../mcp-server.ts";
import { defined } from "../util.ts";
import type { McpToolCtx } from "./shared.ts";

// The daemon holds `workflows.run` until the script ends (120 s limit), so
// the call must wait longer than the 30 s RPC default.
const WORKFLOW_RUN_TIMEOUT_MS = 130_000;

function formatClaimResult(
	slug: string,
	task: LaneTaskInfo | null,
	context?: LaneClaimContext | null,
): string {
	if (!task) {
		const c = context?.counts;
		const extra = c
			? [
					c.ready !== undefined ? `, ${c.ready} ready` : "",
					c.blocked !== undefined ? `, ${c.blocked} blocked` : "",
					c.cancelled ? `, ${c.cancelled} cancelled` : "",
				].join("")
			: "";
		const progress = c
			? ` (${c.done}/${c.total} done, ${c.claimed} claimed, ${c.pending} pending${extra})`
			: "";
		const statusLabel = context?.laneStatus
			? ` [lane_status=${context.laneStatus}]`
			: "";
		const lines = [
			`lane:${slug}: no ready task to claim.${statusLabel}${progress}`,
		];
		if (context?.laneStatus === "completed")
			lines.push(
				"Lane completed: all active tasks are done; no further work remains.",
			);
		if (context?.activeClaims?.length) {
			lines.push("Active claims:");
			for (const cl of context.activeClaims)
				lines.push(
					`- ${cl.taskId} (${cl.title}): owner=${cl.ownerName ?? cl.ownerId ?? "unknown"} (${cl.ownerAlive ? "alive" : "gone"}, heartbeat ${cl.heartbeatAgeSec}s ago)`,
				);
		}
		if (context?.blockedTasks?.length) {
			lines.push("Blocked tasks:");
			for (const b of context.blockedTasks)
				lines.push(
					`- ${b.taskId} (${b.title}): waiting on [${b.waitingOnDeps.join(", ")}]`,
				);
		}
		return lines.join("\n");
	}
	const files = task.files.length ? ` · files: ${task.files.join(", ")}` : "";
	const progress = context?.counts
		? ` · progress: ${context.counts.done}/${context.counts.total}`
		: "";
	const lines = [
		`Claimed ${task.id}: ${task.title} (attempt ${task.attempts}/${task.maxAttempts})${files}${progress}`,
	];
	if (task.claimEpoch !== undefined)
		lines.push(`Claim epoch: ${task.claimEpoch}`);
	const claimToken = (task as LaneTaskInfo & { claimToken?: string })
		.claimToken;
	if (claimToken) lines.push(`Claim token: ${claimToken}`);
	if (context?.goal) lines.push(`Goal: ${context.goal}`);
	if (context?.roomSlug) lines.push(`Room: room:${context.roomSlug}`);
	if (context?.pinnedContract?.length)
		lines.push("Pinned contract:", ...context.pinnedContract);
	if (context?.depResults?.length) {
		lines.push("Upstream results:");
		for (const dep of context.depResults)
			lines.push(`- ${dep.id} (${dep.title}): ${dep.result ?? "done"}`);
	}
	if (task.description) lines.push(`Task:\n${task.description}`);
	return lines.join("\n");
}

function cleanPrefixed(prefix: string, label: string, v?: string): string {
	const t = v?.trim();
	if (!t) throw new Error(`${label} is required.`);
	return t.startsWith(prefix) ? t.slice(prefix.length) : t;
}

export function registerCoordinationTools(ctx: McpToolCtx) {
	const { withInboxNote, tool } = ctx;
	const claimCache = new Map<string, { epoch: number; token: string }>();
	const claimKey = (sessionId: string | undefined, taskId: string) =>
		`${sessionId ?? "anon"}:${taskId}`;
	const rememberClaim = (
		sessionId: string | undefined,
		task: (LaneTaskInfo & { claimToken?: string }) | null | undefined,
	) => {
		if (!task?.claimToken || task.claimEpoch === undefined) return;
		claimCache.set(claimKey(sessionId, task.id), {
			epoch: task.claimEpoch,
			token: task.claimToken,
		});
	};
	const authFor = (
		sessionId: string | undefined,
		taskId: string,
		epoch?: number,
		token?: string,
	) => {
		if (epoch !== undefined || token !== undefined) return { epoch, token };
		const cached = claimCache.get(claimKey(sessionId, taskId));
		return cached ? { epoch: cached.epoch, token: cached.token } : {};
	};
	tool<{
		action: string;
		slug?: string;
		title?: string;
		goal?: string;
		room?: string;
		contract?: string;
		task_id?: string;
		description?: string;
		deps?: string[];
		files?: string[];
		priority?: number;
		max_attempts?: number;
		tasks_json?: string;
		lease_sec?: number;
		wait_seconds?: number;
		result?: string;
		commit_sha?: string;
		branch?: string;
		claim_next?: boolean;
		error?: string;
		reason?: string;
		blocked_kind?: string;
		epoch?: number;
		token?: string;
		labels_json?: string;
		label_json?: string;
		from?: string[];
		workflow?: string;
		args_json?: string;
		include_archived?: boolean;
	}>(
		"lane",
		{
			title: "Coordinate dependent tasks",
			description:
				"Use lane:<slug> for claims, dependencies or retries. Read with get. Claim with wait_seconds, renew with heartbeat and finish with complete, fail, release, or block. Optional run_workflow executes a host script.",
			input: $.object(
				{
					action: $.oneOf([
						"list",
						"get",
						"status",
						"create",
						"add_tasks",
						"claim",
						"heartbeat",
						"complete",
						"fail",
						"release",
						"block",
						"unblock",
						"reopen",
						"requeue",
						"cancel",
						"workflows",
						"run_workflow",
					]),
					slug: $.str({ description: "Lane address (lane:<slug> or slug)." }),
					title: $.str({
						description:
							"Lane title (for create) or single task title (for add_tasks).",
					}),
					goal: $.str({ description: "Optional lane goal statement." }),
					room: $.str({
						description:
							"Optional linked room:<slug> for automatic task notifications.",
					}),
					contract: $.str({
						description:
							"Optional architectural contract to post & pin in the linked swarm room on create (delivered to workers on claim).",
					}),
					task_id: $.str({ description: "Task id (e.g. t_abc123)." }),
					description: $.str({
						description: "Single task instructions or details.",
					}),
					deps: $.strings("Upstream task ids that must complete first."),
					files: $.strings("Owned file globs or paths assigned to the task."),
					priority: $.int({ min: -100, max: 100 }),
					max_attempts: $.int({ min: 1, max: 20 }),
					tasks_json: $.str({
						description:
							'Optional JSON array of tasks: [{"id":"t1","title":"...","deps":[],"files":[],"priority":10}]',
					}),
					lease_sec: $.int({ min: 10, max: 86_400 }),
					wait_seconds: $.int({
						min: 0,
						max: 300,
						description:
							"With action=claim: block up to N seconds for a task to become ready (or return at once if lane completes).",
					}),
					result: $.str({
						description: "Completion summary / PR or commit ref.",
					}),
					commit_sha: $.str({
						description:
							"With action=complete: optional git commit SHA passed cleanly to downstream dependents.",
					}),
					branch: $.str({
						description:
							"With action=complete: optional git branch name passed cleanly to downstream dependents.",
					}),
					claim_next: $.bool(
						"When true on complete, atomically claim the next ready task in the same lane.",
					),
					error: $.str({ description: "Failure reason when action=fail." }),
					reason: $.str({ description: "Reason when action=block." }),
					blocked_kind: $.str({
						description:
							'Kind when action=block ("needs_input", "awaiting_approval", "edited").',
					}),
					epoch: $.int({
						min: 0,
						description: "Claim fencing epoch returned by action=claim.",
					}),
					token: $.str({
						description: "Claim fencing token returned once by action=claim.",
					}),
					labels_json: $.str({
						description:
							'Optional JSON object of task labels (e.g. {"kind":"build"}).',
					}),
					label_json: $.str({
						description:
							'With action=claim: optional JSON object label filter (e.g. {"kind":"build"}).',
					}),
					from: $.strings(
						"With action=claim: optional list of trusted task creator ids.",
					),
					workflow: $.str({
						description:
							"Workflow name (for run_workflow, e.g. release-check).",
					}),
					args_json: $.str({
						description: "Optional JSON object passed as PULSAR_WORKFLOW_ARGS.",
					}),
					include_archived: $.bool(),
				},
				["action"],
			),
			positional: ["action", "slug"],
		},
		async (s, a) => {
			const cleanSlug = (v?: string) => cleanPrefixed("lane:", "slug", v);
			const reqTaskId = () => {
				const id = a.task_id?.trim();
				if (!id) throw new Error("task_id is required.");
				return id;
			};
			const parseLabels = (
				raw?: string,
			): Record<string, string> | undefined => {
				if (!raw?.trim()) return undefined;
				const parsed = JSON.parse(raw) as unknown;
				if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
					throw new Error("labels JSON must be an object.");
				const out: Record<string, string> = {};
				for (const [k, v] of Object.entries(
					parsed as Record<string, unknown>,
				)) {
					if (typeof v === "string") out[k] = v;
				}
				return out;
			};
			const parseTasks = (allowTitleFallback: boolean): LaneTaskInput[] => {
				if (a.tasks_json?.trim()) {
					const parsed = JSON.parse(a.tasks_json) as unknown;
					if (!Array.isArray(parsed))
						throw new Error("tasks_json must be a JSON array.");
					return parsed as LaneTaskInput[];
				}
				if (allowTitleFallback && a.title?.trim())
					return [
						{
							...defined({
								id: a.task_id?.trim() || undefined,
								description: a.description || undefined,
								priority: a.priority,
								deps: a.deps,
								files: a.files,
								maxAttempts: a.max_attempts,
								labels: parseLabels(a.labels_json),
							}),
							title: a.title.trim(),
						},
					];
				return [];
			};
			const run = async (): Promise<string> => {
				switch (a.action) {
					case "list": {
						const r = await s.call<{ items: LaneSummary[] }>("lanes.list", {
							includeArchived: a.include_archived === true,
						});
						return lanesText(r.items);
					}
					case "get":
					case "status":
						return laneDetailText(
							await s.call<LaneDetail>("lanes.get", {
								slug: cleanSlug(a.slug),
							}),
						);
					case "create": {
						const tasks = parseTasks(false);
						const slug = cleanSlug(a.slug);
						return laneDetailText(
							await s.call<LaneDetail>("lanes.create", {
								slug,
								title: a.title ?? slug,
								...defined({
									goal: a.goal,
									roomSlug: a.room,
									contract: a.contract,
									tasks: tasks.length ? tasks : undefined,
								}),
							}),
						);
					}
					case "add_tasks": {
						const tasks = parseTasks(true);
						if (!tasks.length)
							throw new Error("add_tasks needs title or tasks_json.");
						return laneDetailText(
							await s.call<LaneDetail>("lanes.add_tasks", {
								slug: cleanSlug(a.slug),
								tasks,
							}),
						);
					}
					case "claim": {
						const slug = cleanSlug(a.slug);
						const waitSec = a.wait_seconds ?? 0;
						const r = await s.call<{
							task: (LaneTaskInfo & { claimToken?: string }) | null;
							claimToken?: string;
							context?: LaneClaimContext | null;
						}>(
							"lanes.claim",
							{
								slug,
								...defined({
									leaseSec: a.lease_sec,
									label: parseLabels(a.label_json),
									from: a.from?.length ? a.from : undefined,
								}),
								...(waitSec > 0 ? { waitSeconds: waitSec } : {}),
							},
							waitSec > 0 ? (waitSec + 15) * 1000 : undefined,
						);
						const task =
							r.task && r.claimToken && !r.task.claimToken
								? { ...r.task, claimToken: r.claimToken }
								: r.task;
						rememberClaim(s.me?.id, task);
						return formatClaimResult(slug, task, r.context);
					}
					case "heartbeat": {
						const taskId = reqTaskId();
						const auth = authFor(s.me?.id, taskId, a.epoch, a.token);
						const r = await s.call<{ task: LaneTaskInfo }>("lanes.heartbeat", {
							taskId,
							...defined({
								leaseSec: a.lease_sec,
								epoch: auth.epoch,
								token: auth.token,
							}),
						});
						return `Extended lease for ${r.task.id} (${r.task.title}).`;
					}
					case "complete": {
						const taskId = reqTaskId();
						const auth = authFor(s.me?.id, taskId, a.epoch, a.token);
						const r = await s.call<{
							task: LaneTaskInfo;
							counts?: LaneSummary["counts"] | null;
							readyCount?: number;
							nextClaim?: {
								task: LaneTaskInfo | null;
								claimToken?: string;
								context: LaneClaimContext | null;
							};
						}>("lanes.complete", {
							taskId,
							...defined({
								result: a.result || undefined,
								commitSha: a.commit_sha || undefined,
								branch: a.branch || undefined,
								claimNext: a.claim_next ? true : undefined,
								leaseSec: a.lease_sec,
								epoch: auth.epoch,
								token: auth.token,
								label: parseLabels(a.label_json),
								from: a.from?.length ? a.from : undefined,
							}),
						});
						claimCache.delete(claimKey(s.me?.id, taskId));
						const counts = r.counts
							? ` (${r.counts.done}/${r.counts.total} done, ready=${r.readyCount ?? 0})`
							: "";
						const base = `Completed ${r.task.id}: ${r.task.title}.${counts}`;
						if (!r.nextClaim) return base;
						const nextTask =
							r.nextClaim.task && r.nextClaim.claimToken
								? { ...r.nextClaim.task, claimToken: r.nextClaim.claimToken }
								: r.nextClaim.task;
						rememberClaim(s.me?.id, nextTask);
						const next = formatClaimResult(
							r.task.laneSlug,
							nextTask,
							r.nextClaim.context,
						);
						return `${base}\n\n${next}`;
					}
					case "fail": {
						const taskId = reqTaskId();
						const auth = authFor(s.me?.id, taskId, a.epoch, a.token);
						const r = await s.call<{ task: LaneTaskInfo }>("lanes.fail", {
							taskId,
							...defined({
								error: a.error || undefined,
								epoch: auth.epoch,
								token: auth.token,
							}),
						});
						claimCache.delete(claimKey(s.me?.id, taskId));
						return `Task ${r.task.id} -> ${r.task.status}${r.task.error ? ` (${r.task.error})` : ""}.`;
					}
					case "release": {
						const taskId = reqTaskId();
						const auth = authFor(s.me?.id, taskId, a.epoch, a.token);
						const r = await s.call<{ task: LaneTaskInfo }>("lanes.release", {
							taskId,
							...defined({ epoch: auth.epoch, token: auth.token }),
						});
						claimCache.delete(claimKey(s.me?.id, taskId));
						return `Task ${r.task.id} -> ${r.task.status}.`;
					}
					case "block": {
						const taskId = reqTaskId();
						const auth = authFor(s.me?.id, taskId, a.epoch, a.token);
						const r = await s.call<{ task: LaneTaskInfo }>("lanes.block", {
							taskId,
							reason: a.reason ?? "blocked",
							...defined({
								kind: a.blocked_kind,
								epoch: auth.epoch,
								token: auth.token,
							}),
						});
						claimCache.delete(claimKey(s.me?.id, taskId));
						return `Task ${r.task.id} -> ${r.task.status} (${r.task.blockedKind ?? "needs_input"}: ${r.task.blockedReason ?? ""}).`;
					}
					case "unblock":
					case "reopen":
					case "requeue":
					case "cancel": {
						const r = await s.call<{ task: LaneTaskInfo }>(
							`lanes.${a.action}`,
							{ taskId: reqTaskId() },
						);
						return `Task ${r.task.id} -> ${r.task.status}.`;
					}
					case "workflows": {
						const [list, runs] = await Promise.all([
							s.call<{ items: WorkflowInfo[] }>("workflows.list"),
							s.call<{ items: WorkflowRunInfo[] }>("workflows.runs", {
								limit: 10,
							}),
						]);
						return workflowsText(list.items, runs.items);
					}
					case "run_workflow": {
						const name = a.workflow?.trim() || a.slug?.trim();
						if (!name) throw new Error("workflow name is required.");
						const args = a.args_json?.trim()
							? (JSON.parse(a.args_json) as Record<string, unknown>)
							: {};
						const r = await s
							.call<{ run: WorkflowRunInfo }>(
								"workflows.run",
								{ name, args },
								WORKFLOW_RUN_TIMEOUT_MS,
							)
							.catch((e: Error) => {
								if (!e.message.includes("did not answer workflows.run"))
									throw e;
								throw new Error(
									`workflow:${name} gave no result in ${WORKFLOW_RUN_TIMEOUT_MS / 1000} s and can still be running. Do not start it again; read its result with lane action=workflows.`,
								);
							});
						const out = r.run.stdout.trim() || r.run.stderr.trim();
						return `workflow:${r.run.name} (${r.run.id}) -> ${r.run.status} (exit ${r.run.exitCode ?? "?"})${out ? `\n${out.slice(0, 2000)}` : ""}`;
					}
					default:
						throw new Error(`Unknown lane action "${a.action}".`);
				}
			};
			return withInboxNote(s, await run());
		},
	);

	tool<{
		action: string;
		id?: string;
		name?: string;
		kind?: string;
		expr?: string;
		interval_sec?: number;
		target?: string;
		prompt?: string;
		skip_if_busy?: boolean;
		limit?: number;
	}>(
		"schedule",
		{
			title: "Manage recurring work",
			description:
				"Only for requested recurrence. Manage cron or interval checks (schedule:<id>). Use wait for one result.",
			input: $.object(
				{
					action: $.oneOf([
						"list",
						"get",
						"create",
						"update",
						"pause",
						"resume",
						"trigger",
						"delete",
						"runs",
					]),
					id: $.str({ description: "Schedule address (schedule:<id> or id)." }),
					name: $.str({ description: "Short schedule name." }),
					kind: $.oneOf(["cron", "heartbeat"]),
					expr: $.str({
						description:
							'Cron expression (e.g. "*/5 * * * *", "@hourly", "@every 5m").',
					}),
					interval_sec: $.int({
						min: 10,
						max: 86_400,
						description: "Heartbeat interval in seconds.",
					}),
					target: $.str({
						description:
							"agent:<id>, select:<terms>, room:<slug>, lane:<slug>, or workflow:<name>.",
					}),
					prompt: $.str({
						description: "Prompt or check instruction delivered on each run.",
					}),
					skip_if_busy: $.bool(
						"Skip single-agent heartbeats while the target is busy/needs-you (default true).",
					),
					limit: $.int({ min: 1, max: 100 }),
				},
				["action"],
			),
			positional: ["action", "id"],
		},
		async (s, a) => {
			const cleanId = (v?: string) => cleanPrefixed("schedule:", "id", v);
			const run = async (): Promise<string> => {
				switch (a.action) {
					case "list":
						return schedulesText(
							(await s.call<{ items: ScheduleInfo[] }>("schedules.list")).items,
						);
					case "get":
					case "pause":
					case "resume": {
						const r = await s.call<{ schedule: ScheduleInfo }>(
							`schedules.${a.action}`,
							{ id: cleanId(a.id) },
						);
						return schedulesText([r.schedule]);
					}
					case "create": {
						if (!a.name?.trim() || !a.target?.trim())
							throw new Error("create requires name and target.");
						const r = await s.call<{ schedule: ScheduleInfo }>(
							"schedules.create",
							{
								name: a.name.trim(),
								kind: a.kind === "heartbeat" ? "heartbeat" : "cron",
								target: a.target.trim(),
								prompt: a.prompt ?? "",
								...defined({
									expr: a.expr,
									intervalSec: a.interval_sec,
									skipIfBusy: a.skip_if_busy,
								}),
							},
						);
						return schedulesText([r.schedule]);
					}
					case "update": {
						const r = await s.call<{ schedule: ScheduleInfo }>(
							"schedules.update",
							{
								id: cleanId(a.id),
								...defined({
									name: a.name,
									expr: a.expr,
									intervalSec: a.interval_sec,
									target: a.target,
									prompt: a.prompt,
									skipIfBusy: a.skip_if_busy,
								}),
							},
						);
						return schedulesText([r.schedule]);
					}
					case "trigger": {
						const id = cleanId(a.id);
						const r = await s.call<{ run: ScheduleRunInfo }>(
							"schedules.trigger",
							{ id },
						);
						return scheduleRunsText(id, [r.run]);
					}
					case "delete": {
						const id = cleanId(a.id);
						await s.call("schedules.delete", { id });
						return `Deleted schedule:${id}.`;
					}
					case "runs": {
						const id = cleanId(a.id);
						const r = await s.call<{ items: ScheduleRunInfo[] }>(
							"schedules.runs",
							{ id, ...defined({ limit: a.limit }) },
						);
						return scheduleRunsText(id, r.items);
					}
					default:
						throw new Error(`Unknown schedule action "${a.action}".`);
				}
			};
			return withInboxNote(s, await run());
		},
	);

	tool<{
		action: string;
		id?: string;
		name?: string;
		filter_json?: string;
		target?: string;
		prompt?: string;
		cooldown_sec?: number;
		limit?: number;
	}>(
		"watcher",
		{
			title: "Manage event watchers",
			description:
				"Create, list, pause, resume, update, delete, or inspect runs for declarative event watchers.",
			input: $.object(
				{
					action: $.oneOf([
						"list",
						"get",
						"create",
						"update",
						"pause",
						"resume",
						"delete",
						"runs",
					]),
					id: $.str({ description: "Watcher id." }),
					name: $.str({ description: "Watcher name." }),
					filter_json: $.str({
						description:
							'JSON filter object: {"event":"room|lane|agent:status|message","room":"...","lane":"...","status":"...","labels":{},"mention":"...","source":"..."}',
					}),
					target: $.str({ description: "Target address to notify or run." }),
					prompt: $.str({ description: "Prompt template for watcher runs." }),
					cooldown_sec: $.int({ min: 0, max: 86_400 }),
					limit: $.int({ min: 1, max: 100 }),
				},
				["action"],
			),
			positional: ["action", "id"],
		},
		async (s, a) => {
			const reqId = () => {
				const id = a.id?.trim();
				if (!id) throw new Error("id is required.");
				return id;
			};
			const parseFilter = (): WatcherFilter =>
				a.filter_json?.trim()
					? (JSON.parse(a.filter_json) as WatcherFilter)
					: {};
			const fmtWatcher = (w: WatcherInfo) =>
				`- ${w.id} [${w.status}] ${w.name} -> ${w.target} (cooldown=${w.cooldownSec}s)${w.lastStatus ? ` last=${w.lastStatus}` : ""}`;
			const run = async (): Promise<string> => {
				switch (a.action) {
					case "list": {
						const r = await s.call<{ items: WatcherInfo[] }>("watchers.list");
						return r.items.length
							? r.items.map(fmtWatcher).join("\n")
							: "No watchers.";
					}
					case "get":
					case "pause":
					case "resume": {
						const r = await s.call<{ watcher: WatcherInfo }>(
							`watchers.${a.action}`,
							{ id: reqId() },
						);
						return fmtWatcher(r.watcher);
					}
					case "create": {
						if (!a.name?.trim() || !a.target?.trim() || !a.prompt?.trim())
							throw new Error("create requires name, target, and prompt.");
						const r = await s.call<{ watcher: WatcherInfo }>(
							"watchers.create",
							{
								name: a.name.trim(),
								filter: parseFilter(),
								target: a.target.trim(),
								prompt: a.prompt.trim(),
								...defined({ cooldownSec: a.cooldown_sec }),
							},
						);
						return fmtWatcher(r.watcher);
					}
					case "update": {
						const r = await s.call<{ watcher: WatcherInfo }>(
							"watchers.update",
							{
								id: reqId(),
								...defined({
									name: a.name,
									filter: a.filter_json ? parseFilter() : undefined,
									target: a.target,
									prompt: a.prompt,
									cooldownSec: a.cooldown_sec,
								}),
							},
						);
						return fmtWatcher(r.watcher);
					}
					case "delete": {
						const id = reqId();
						await s.call("watchers.delete", { id });
						return `Deleted watcher ${id}.`;
					}
					case "runs": {
						const id = reqId();
						const r = await s.call<{ items: WatcherRunInfo[] }>(
							"watchers.runs",
							{ id, ...defined({ limit: a.limit }) },
						);
						return r.items.length
							? r.items
									.map(
										(run) =>
											`- ${run.id} [${run.status}] attempts=${run.attempts} thread=${run.threadKey}${run.detail ? ` (${run.detail})` : ""}`,
									)
									.join("\n")
							: `No runs for watcher ${id}.`;
					}
					default:
						throw new Error(`Unknown watcher action "${a.action}".`);
				}
			};
			return withInboxNote(s, await run());
		},
	);

	tool<{
		action: string;
		slug: string;
		body?: string;
		reply_to?: string;
		pinned?: boolean;
		after_seq?: number;
		idempotency_key?: string;
	}>(
		"room",
		{
			title: "Post to room with concurrency checks",
			description:
				"Post to a room with optional optimistic concurrency (after_seq) and idempotency_key.",
			input: $.object(
				{
					action: $.oneOf(["post"]),
					slug: $.str({ description: "Room address (room:<slug> or slug)." }),
					body: $.str({ description: "Message body." }),
					reply_to: $.str({ description: "Optional parent message id." }),
					pinned: $.bool("Pin message."),
					after_seq: $.int({
						min: 0,
						description:
							"Fail with conflict/newer_message if newer messages exist after this seq.",
					}),
					idempotency_key: $.str({
						description: "Optional idempotency key scoped to room and sender.",
					}),
				},
				["action", "slug"],
			),
			positional: ["action", "slug"],
		},
		async (s, a) => {
			if (a.action !== "post")
				throw new Error(`Unknown room action "${a.action}".`);
			if (!a.body?.trim()) throw new Error("body is required.");
			const r = await s.call<{
				roomMessage: RoomMessageInfo;
				deduplicated?: boolean;
			}>("rooms.post", {
				slug: cleanPrefixed("room:", "slug", a.slug),
				body: a.body,
				...defined({
					replyTo: a.reply_to,
					pinned: a.pinned,
					afterSeq: a.after_seq,
					idempotencyKey: a.idempotency_key,
				}),
			});
			const tag = r.deduplicated ? " (deduplicated)" : "";
			return withInboxNote(
				s,
				`Posted room:${r.roomMessage.roomSlug} #${r.roomMessage.seq} (${r.roomMessage.id})${tag}.`,
			);
		},
	);
}
