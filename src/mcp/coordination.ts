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
	ScheduleInfo,
	ScheduleRunInfo,
	WorkflowInfo,
	WorkflowRunInfo,
} from "../http/wire.ts";
import { schema as $ } from "../mcp-server.ts";
import type { McpToolCtx } from "./shared.ts";

function formatClaimResult(
	slug: string,
	task: LaneTaskInfo | null,
	context?: LaneClaimContext | null,
): string {
	if (!task) {
		const c = context?.counts;
		const readyPart = c?.ready !== undefined ? `, ${c.ready} ready` : "";
		const blockedPart =
			c?.blocked !== undefined ? `, ${c.blocked} blocked` : "";
		const cancelledPart = c?.cancelled ? `, ${c.cancelled} cancelled` : "";
		const progress = c
			? ` (${c.done}/${c.total} done, ${c.claimed} claimed, ${c.pending} pending${readyPart}${blockedPart}${cancelledPart})`
			: "";
		const statusLabel = context?.laneStatus
			? ` [lane_status=${context.laneStatus}]`
			: "";
		const lines = [
			`lane:${slug}: no ready task to claim.${statusLabel}${progress}`,
		];
		if (context?.laneStatus === "completed") {
			lines.push(
				"Lane completed: all active tasks are done; no further work remains.",
			);
		}
		if (context?.activeClaims?.length) {
			lines.push("Active claims:");
			for (const cl of context.activeClaims) {
				lines.push(
					`- ${cl.taskId} (${cl.title}): owner=${cl.ownerName ?? cl.ownerId ?? "unknown"} (${cl.ownerAlive ? "alive" : "gone"}, heartbeat ${cl.heartbeatAgeSec}s ago)`,
				);
			}
		}
		if (context?.blockedTasks?.length) {
			lines.push("Blocked tasks:");
			for (const b of context.blockedTasks) {
				lines.push(
					`- ${b.taskId} (${b.title}): waiting on [${b.waitingOnDeps.join(", ")}]`,
				);
			}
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
	if (context?.goal) lines.push(`Goal: ${context.goal}`);
	if (context?.roomSlug) lines.push(`Room: room:${context.roomSlug}`);
	if (context?.pinnedContract?.length) {
		lines.push("Pinned contract:");
		for (const body of context.pinnedContract) lines.push(body);
	}
	if (context?.depResults?.length) {
		lines.push("Upstream results:");
		for (const dep of context.depResults) {
			lines.push(`- ${dep.id} (${dep.title}): ${dep.result ?? "done"}`);
		}
	}
	if (task.description) {
		lines.push(`Task:\n${task.description}`);
	}
	return lines.join("\n");
}

export function registerCoordinationTools(ctx: McpToolCtx) {
	const { withInboxNote, tool } = ctx;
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
		workflow?: string;
		args_json?: string;
		include_archived?: boolean;
	}>(
		"lane",
		{
			title: "Coordinate swarm task lanes and durable workflows",
			description:
				"SQLite task queues (lane:<slug>) with atomic claim (wait_seconds), DAGs, leases, get/status, complete(claim_next, commit_sha, branch), and workflows in ~/.local/state/pulsar/workflows/.",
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
			const cleanSlug = (v?: string) => {
				if (!v?.trim()) throw new Error("slug is required.");
				return v.trim().startsWith("lane:") ? v.trim().slice(5) : v.trim();
			};
			const parseTasks = (allowTitleFallback: boolean): LaneTaskInput[] => {
				if (a.tasks_json?.trim()) {
					const parsed = JSON.parse(a.tasks_json) as unknown;
					if (!Array.isArray(parsed))
						throw new Error("tasks_json must be a JSON array.");
					return parsed as LaneTaskInput[];
				}
				if (allowTitleFallback && a.title?.trim()) {
					return [
						{
							...(a.task_id?.trim() ? { id: a.task_id.trim() } : {}),
							title: a.title.trim(),
							...(a.description ? { description: a.description } : {}),
							...(a.priority !== undefined ? { priority: a.priority } : {}),
							...(a.deps ? { deps: a.deps } : {}),
							...(a.files ? { files: a.files } : {}),
							...(a.max_attempts !== undefined
								? { maxAttempts: a.max_attempts }
								: {}),
						},
					];
				}
				return [];
			};
			switch (a.action) {
				case "list": {
					const r = await s.call<{
						items: import("../http/wire.ts").LaneSummary[];
					}>("lanes.list", { includeArchived: a.include_archived === true });
					return withInboxNote(s, lanesText(r.items));
				}
				case "get":
				case "status": {
					const d = await s.call<LaneDetail>("lanes.get", {
						slug: cleanSlug(a.slug),
					});
					return withInboxNote(s, laneDetailText(d));
				}
				case "create": {
					const tasks = parseTasks(false);
					const d = await s.call<LaneDetail>("lanes.create", {
						slug: cleanSlug(a.slug),
						title: a.title ?? cleanSlug(a.slug),
						...(a.goal !== undefined ? { goal: a.goal } : {}),
						...(a.room !== undefined ? { roomSlug: a.room } : {}),
						...(a.contract !== undefined ? { contract: a.contract } : {}),
						...(tasks.length ? { tasks } : {}),
					});
					return withInboxNote(s, laneDetailText(d));
				}
				case "add_tasks": {
					const tasks = parseTasks(true);
					if (!tasks.length)
						throw new Error("add_tasks needs title or tasks_json.");
					const d = await s.call<LaneDetail>("lanes.add_tasks", {
						slug: cleanSlug(a.slug),
						tasks,
					});
					return withInboxNote(s, laneDetailText(d));
				}
				case "claim": {
					const slug = cleanSlug(a.slug);
					const waitSec = a.wait_seconds ?? 0;
					const r = await s.call<{
						task: LaneTaskInfo | null;
						context?: LaneClaimContext | null;
					}>(
						"lanes.claim",
						{
							slug,
							...(a.lease_sec !== undefined ? { leaseSec: a.lease_sec } : {}),
							...(waitSec > 0 ? { waitSeconds: waitSec } : {}),
						},
						waitSec > 0 ? (waitSec + 15) * 1000 : undefined,
					);
					return withInboxNote(s, formatClaimResult(slug, r.task, r.context));
				}
				case "heartbeat": {
					if (!a.task_id?.trim()) throw new Error("task_id is required.");
					const r = await s.call<{ task: LaneTaskInfo }>("lanes.heartbeat", {
						taskId: a.task_id.trim(),
						...(a.lease_sec !== undefined ? { leaseSec: a.lease_sec } : {}),
					});
					return withInboxNote(
						s,
						`Extended lease for ${r.task.id} (${r.task.title}).`,
					);
				}
				case "complete": {
					if (!a.task_id?.trim()) throw new Error("task_id is required.");
					const r = await s.call<{
						task: LaneTaskInfo;
						counts?: LaneSummary["counts"] | null;
						readyCount?: number;
						nextClaim?: {
							task: LaneTaskInfo | null;
							context: LaneClaimContext | null;
						};
					}>("lanes.complete", {
						taskId: a.task_id.trim(),
						...(a.result ? { result: a.result } : {}),
						...(a.commit_sha ? { commitSha: a.commit_sha } : {}),
						...(a.branch ? { branch: a.branch } : {}),
						...(a.claim_next ? { claimNext: true } : {}),
						...(a.lease_sec !== undefined ? { leaseSec: a.lease_sec } : {}),
					});
					const counts = r.counts
						? ` (${r.counts.done}/${r.counts.total} done, ready=${r.readyCount ?? 0})`
						: "";
					const base = `Completed ${r.task.id}: ${r.task.title}.${counts}`;
					if (!r.nextClaim) return withInboxNote(s, base);
					const next = formatClaimResult(
						r.task.laneSlug,
						r.nextClaim.task,
						r.nextClaim.context,
					);
					return withInboxNote(s, `${base}\n\n${next}`);
				}
				case "fail": {
					if (!a.task_id?.trim()) throw new Error("task_id is required.");
					const r = await s.call<{ task: LaneTaskInfo }>("lanes.fail", {
						taskId: a.task_id.trim(),
						...(a.error ? { error: a.error } : {}),
					});
					return withInboxNote(
						s,
						`Task ${r.task.id} -> ${r.task.status}${r.task.error ? ` (${r.task.error})` : ""}.`,
					);
				}
				case "requeue":
				case "cancel": {
					if (!a.task_id?.trim()) throw new Error("task_id is required.");
					const r = await s.call<{ task: LaneTaskInfo }>(
						a.action === "requeue" ? "lanes.requeue" : "lanes.cancel",
						{ taskId: a.task_id.trim() },
					);
					return withInboxNote(s, `Task ${r.task.id} -> ${r.task.status}.`);
				}
				case "workflows": {
					const [list, runs] = await Promise.all([
						s.call<{ items: WorkflowInfo[] }>("workflows.list"),
						s.call<{ items: WorkflowRunInfo[] }>("workflows.runs", {
							limit: 10,
						}),
					]);
					return withInboxNote(s, workflowsText(list.items, runs.items));
				}
				case "run_workflow": {
					const name = a.workflow?.trim() || a.slug?.trim();
					if (!name) throw new Error("workflow name is required.");
					const args = a.args_json?.trim()
						? (JSON.parse(a.args_json) as Record<string, unknown>)
						: {};
					const r = await s.call<{ run: WorkflowRunInfo }>("workflows.run", {
						name,
						args,
					});
					const out = r.run.stdout.trim() || r.run.stderr.trim();
					return withInboxNote(
						s,
						`workflow:${r.run.name} (${r.run.id}) -> ${r.run.status} (exit ${r.run.exitCode ?? "?"})${out ? `\n${out.slice(0, 2000)}` : ""}`,
					);
				}
				default:
					throw new Error(`Unknown lane action "${a.action}".`);
			}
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
			title: "Manage cron schedules and agent heartbeats",
			description:
				"Create, pause, resume, trigger, or inspect recurring cron schedules and session heartbeats (schedule:<id>).",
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
			const cleanId = (v?: string) => {
				if (!v?.trim()) throw new Error("id is required.");
				const t = v.trim();
				return t.startsWith("schedule:") ? t.slice(9) : t;
			};
			switch (a.action) {
				case "list": {
					const r = await s.call<{ items: ScheduleInfo[] }>("schedules.list");
					return withInboxNote(s, schedulesText(r.items));
				}
				case "get": {
					const r = await s.call<{ schedule: ScheduleInfo }>("schedules.get", {
						id: cleanId(a.id),
					});
					return withInboxNote(s, schedulesText([r.schedule]));
				}
				case "create": {
					if (!a.name?.trim() || !a.target?.trim())
						throw new Error("create requires name and target.");
					const r = await s.call<{ schedule: ScheduleInfo }>(
						"schedules.create",
						{
							name: a.name.trim(),
							kind: a.kind === "heartbeat" ? "heartbeat" : "cron",
							...(a.expr !== undefined ? { expr: a.expr } : {}),
							...(a.interval_sec !== undefined
								? { intervalSec: a.interval_sec }
								: {}),
							target: a.target.trim(),
							prompt: a.prompt ?? "",
							...(a.skip_if_busy !== undefined
								? { skipIfBusy: a.skip_if_busy }
								: {}),
						},
					);
					return withInboxNote(s, schedulesText([r.schedule]));
				}
				case "update": {
					const r = await s.call<{ schedule: ScheduleInfo }>(
						"schedules.update",
						{
							id: cleanId(a.id),
							...(a.name !== undefined ? { name: a.name } : {}),
							...(a.expr !== undefined ? { expr: a.expr } : {}),
							...(a.interval_sec !== undefined
								? { intervalSec: a.interval_sec }
								: {}),
							...(a.target !== undefined ? { target: a.target } : {}),
							...(a.prompt !== undefined ? { prompt: a.prompt } : {}),
							...(a.skip_if_busy !== undefined
								? { skipIfBusy: a.skip_if_busy }
								: {}),
						},
					);
					return withInboxNote(s, schedulesText([r.schedule]));
				}
				case "pause": {
					const r = await s.call<{ schedule: ScheduleInfo }>(
						"schedules.pause",
						{
							id: cleanId(a.id),
						},
					);
					return withInboxNote(s, schedulesText([r.schedule]));
				}
				case "resume": {
					const r = await s.call<{ schedule: ScheduleInfo }>(
						"schedules.resume",
						{
							id: cleanId(a.id),
						},
					);
					return withInboxNote(s, schedulesText([r.schedule]));
				}
				case "trigger": {
					const id = cleanId(a.id);
					const r = await s.call<{ run: ScheduleRunInfo }>(
						"schedules.trigger",
						{
							id,
						},
					);
					return withInboxNote(s, scheduleRunsText(id, [r.run]));
				}
				case "delete": {
					const id = cleanId(a.id);
					await s.call("schedules.delete", { id });
					return withInboxNote(s, `Deleted schedule:${id}.`);
				}
				case "runs": {
					const id = cleanId(a.id);
					const r = await s.call<{ items: ScheduleRunInfo[] }>(
						"schedules.runs",
						{
							id,
							...(a.limit !== undefined ? { limit: a.limit } : {}),
						},
					);
					return withInboxNote(s, scheduleRunsText(id, r.items));
				}
				default:
					throw new Error(`Unknown schedule action "${a.action}".`);
			}
		},
	);
}
