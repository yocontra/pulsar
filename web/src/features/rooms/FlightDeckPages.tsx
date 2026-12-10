import {
	CheckCircle2Icon,
	ClockIcon,
	PauseIcon,
	PlayIcon,
	PlusIcon,
	RefreshCwIcon,
	RotateCcwIcon,
	Trash2Icon,
	WorkflowIcon,
	XCircleIcon,
} from "lucide-react";
import {
	type FormEvent,
	useCallback,
	useEffect,
	useRef,
	useState,
} from "react";
import { ApiError, api, ProveCancelled, request } from "../../api/client.ts";
import type {
	LaneDetail,
	LaneSummary,
	LaneTaskInfo,
	LaneTaskStatus,
	ScheduleInfo,
	ScheduleRunInfo,
	WorkflowInfo,
	WorkflowRunInfo,
} from "../../api/types.ts";
import { ago, plural } from "../../ds/index.ts";
import type { PageProps } from "../../lib/registry.tsx";
import { navigate } from "../../lib/router.ts";
import { observer } from "../../lib/signals.ts";
import { flightDeckVersion, showToast } from "../../lib/store.ts";
import { PageShell } from "../../mobile/ui/PageShell.tsx";
import "./flightdeck.css";

type Tab = "lanes" | "schedules" | "workflows";

function errText(e: unknown, fallback: string): string {
	if (e instanceof ApiError) return e.message;
	if (e instanceof Error && e.message) return e.message;
	return fallback;
}

const TASK_GROUPS: { status: LaneTaskStatus; label: string }[] = [
	{ status: "pending", label: "Pending" },
	{ status: "claimed", label: "In Progress" },
	{ status: "done", label: "Done" },
	{ status: "failed", label: "Failed" },
	{ status: "cancelled", label: "Cancelled" },
];

function pillTone(status: string): string {
	if (status === "done" || status === "ok" || status === "active") return "ok";
	if (status === "claimed" || status === "running") return "busy";
	if (status === "failed" || status === "error" || status === "timeout")
		return "err";
	if (status === "paused" || status === "skipped") return "warn";
	return "";
}

const FlightDeckBody = observer(function FlightDeckBody({
	initialTab,
	mobile = false,
}: {
	initialTab?: Tab;
	mobile?: boolean;
}) {
	const rev = flightDeckVersion.value;
	const [tab, setTab] = useState<Tab>(initialTab ?? "lanes");
	const [lanes, setLanes] = useState<LaneSummary[]>([]);
	const [activeSlug, setActiveSlug] = useState<string | null>(null);
	const activeSlugRef = useRef<string | null>(null);
	activeSlugRef.current = activeSlug;
	const [detail, setDetail] = useState<LaneDetail | null>(null);
	const [schedules, setSchedules] = useState<ScheduleInfo[]>([]);
	const [runsBySched, setRunsBySched] = useState<
		Record<string, ScheduleRunInfo[]>
	>({});
	const [expandedSched, setExpandedSched] = useState<string | null>(null);
	const [workflows, setWorkflows] = useState<WorkflowInfo[]>([]);
	const [wfRuns, setWfRuns] = useState<WorkflowRunInfo[]>([]);
	const [loading, setLoading] = useState(true);
	const [busy, setBusy] = useState(false);

	// Inline creation forms
	const [showNewLane, setShowNewLane] = useState(false);
	const [laneSlug, setLaneSlug] = useState("");
	const [laneTitle, setLaneTitle] = useState("");
	const [laneGoal, setLaneGoal] = useState("");
	const [laneRoom, setLaneRoom] = useState("");

	const [showAddTask, setShowAddTask] = useState(false);
	const [taskTitle, setTaskTitle] = useState("");
	const [taskDeps, setTaskDeps] = useState("");
	const [taskFiles, setTaskFiles] = useState("");
	const [taskPriority, setTaskPriority] = useState("10");

	const [showNewSched, setShowNewSched] = useState(false);
	const [schedName, setSchedName] = useState("");
	const [schedKind, setSchedKind] = useState<"cron" | "heartbeat">("heartbeat");
	const [schedExpr, setSchedExpr] = useState("*/15 * * * *");
	const [schedSec, setSchedSec] = useState("120");
	const [schedTarget, setSchedTarget] = useState("select:role=worker");
	const [schedPrompt, setSchedPrompt] = useState(
		"Report blocked work or claim the next ready task.",
	);

	const loadAll = useCallback(async () => {
		try {
			const [lRes, sRes, wRes, wrRes] = await Promise.all([
				request<{ items: LaneSummary[] }>("/lanes"),
				request<{ items: ScheduleInfo[] }>("/schedules"),
				request<{ items: WorkflowInfo[] }>("/workflows"),
				request<{ items: WorkflowRunInfo[] }>("/workflows/runs"),
			]);
			setLanes(lRes.items);
			setSchedules(sRes.items);
			setWorkflows(wRes.items);
			setWfRuns(wrRes.items);
			const cur = activeSlugRef.current;
			const nextSlug =
				cur && lRes.items.some((x) => x.slug === cur)
					? cur
					: (lRes.items[0]?.slug ?? null);
			activeSlugRef.current = nextSlug;
			setActiveSlug(nextSlug);
			if (nextSlug) {
				const d = await request<LaneDetail>(
					`/lanes/${encodeURIComponent(nextSlug)}`,
				);
				setDetail(d);
			} else {
				setDetail(null);
			}
		} catch (e) {
			showToast(errText(e, "Failed to load Flight Deck data."), "warn");
		} finally {
			setLoading(false);
		}
	}, []);

	useEffect(() => {
		void rev;
		void loadAll();
	}, [rev, loadAll]);

	async function selectLane(slug: string) {
		activeSlugRef.current = slug;
		setActiveSlug(slug);
		try {
			const d = await request<LaneDetail>(`/lanes/${encodeURIComponent(slug)}`);
			if (activeSlugRef.current === slug) setDetail(d);
		} catch (e) {
			showToast(errText(e, "Failed to load lane."), "warn");
		}
	}

	async function actLane(
		payload: Record<string, unknown>,
		path: string,
		okMsg: string,
	) {
		if (busy) return;
		setBusy(true);
		try {
			await api.acting("lanes.manage", {}, payload, (assertion) =>
				request(path, {
					method: "POST",
					body: {
						...payload,
						...(assertion !== undefined ? { assertion } : {}),
					},
				}),
			);
			showToast(okMsg, "ok");
			await loadAll();
		} catch (e) {
			if (!(e instanceof ProveCancelled))
				showToast(errText(e, "Lane action failed."), "warn");
		} finally {
			setBusy(false);
		}
	}

	async function createLane(e: FormEvent) {
		e.preventDefault();
		const cleanSlug = laneSlug
			.trim()
			.toLowerCase()
			.replace(/[^a-z0-9_-]+/g, "-")
			.replace(/^-+|-+$/g, "");
		if (!cleanSlug || !laneTitle.trim()) return;
		await actLane(
			{
				action: "create",
				slug: cleanSlug,
				title: laneTitle.trim(),
				...(laneGoal.trim() ? { goal: laneGoal.trim() } : {}),
				...(laneRoom.trim() ? { roomSlug: laneRoom.trim() } : {}),
			},
			"/lanes",
			`Created lane:${cleanSlug}`,
		);
		setActiveSlug(cleanSlug);
		setLaneSlug("");
		setLaneTitle("");
		setLaneGoal("");
		setLaneRoom("");
		setShowNewLane(false);
	}

	async function addTask(e: FormEvent) {
		e.preventDefault();
		if (!activeSlug || !taskTitle.trim()) return;
		const deps = taskDeps
			.split(",")
			.map((s) => s.trim())
			.filter(Boolean);
		const files = taskFiles
			.split(",")
			.map((s) => s.trim())
			.filter(Boolean);
		const priority = Number(taskPriority) || 0;
		const tasks = [
			{
				title: taskTitle.trim(),
				priority,
				...(deps.length ? { deps } : {}),
				...(files.length ? { files } : {}),
			},
		];
		await actLane(
			{ action: "add_tasks", slug: activeSlug, tasks },
			`/lanes/${encodeURIComponent(activeSlug)}/tasks`,
			`Added task to lane:${activeSlug}`,
		);
		setTaskTitle("");
		setTaskDeps("");
		setTaskFiles("");
		setShowAddTask(false);
	}

	async function taskAction(
		task: LaneTaskInfo,
		action: "complete" | "requeue" | "cancel",
	) {
		await actLane(
			{ action, taskId: task.id },
			`/lanes/tasks/${encodeURIComponent(task.id)}/action`,
			`${task.id} -> ${action}`,
		);
	}

	async function actSchedule(
		payload: Record<string, unknown>,
		path: string,
		method: "POST" | "DELETE",
		okMsg: string,
	) {
		if (busy) return;
		setBusy(true);
		try {
			await api.acting("schedules.manage", {}, payload, (assertion) =>
				request(path, {
					method,
					body: {
						...payload,
						...(assertion !== undefined ? { assertion } : {}),
					},
				}),
			);
			showToast(okMsg, "ok");
			await loadAll();
		} catch (e) {
			if (!(e instanceof ProveCancelled))
				showToast(errText(e, "Schedule action failed."), "warn");
		} finally {
			setBusy(false);
		}
	}

	async function createSchedule(e: FormEvent) {
		e.preventDefault();
		if (!schedName.trim() || !schedTarget.trim()) return;
		await actSchedule(
			{
				action: "create",
				name: schedName.trim(),
				kind: schedKind,
				...(schedKind === "cron"
					? { expr: schedExpr.trim() }
					: { intervalSec: Math.max(10, Number(schedSec) || 60) }),
				target: schedTarget.trim(),
				prompt: schedPrompt.trim(),
				skipIfBusy: true,
			},
			"/schedules",
			"POST",
			`Created schedule ${schedName.trim()}`,
		);
		setSchedName("");
		setShowNewSched(false);
	}

	async function toggleRuns(id: string) {
		if (expandedSched === id) {
			setExpandedSched(null);
			return;
		}
		setExpandedSched(id);
		try {
			const r = await request<{ items: ScheduleRunInfo[] }>(
				`/schedules/${encodeURIComponent(id)}/runs`,
			);
			setRunsBySched((cur) => ({ ...cur, [id]: r.items }));
		} catch (e) {
			showToast(errText(e, "Failed to load schedule runs."), "warn");
		}
	}

	async function runWorkflow(name: string) {
		if (busy) return;
		setBusy(true);
		try {
			const res = await api.acting(
				"workflows.manage",
				{},
				{ name, args: {} },
				(assertion) =>
					request<{ run: WorkflowRunInfo }>(
						`/workflows/${encodeURIComponent(name)}/run`,
						{
							method: "POST",
							body: {
								name,
								args: {},
								...(assertion !== undefined ? { assertion } : {}),
							},
						},
					),
			);
			showToast(`Workflow ${name} finished (${res.run.status})`, "ok");
			await loadAll();
		} catch (e) {
			if (!(e instanceof ProveCancelled))
				showToast(errText(e, "Workflow failed."), "warn");
		} finally {
			setBusy(false);
		}
	}

	return (
		<div className={mobile ? "fd-phone-body" : "fd-body"}>
			<div className="fd-toolbar">
				<div
					className="fd-tabs"
					role="tablist"
					aria-label="Flight Deck sections"
				>
					{(
						[
							["lanes", `Lanes (${lanes.length})`],
							["schedules", `Schedules (${schedules.length})`],
							["workflows", `Workflows (${workflows.length})`],
						] as const
					).map(([key, label]) => (
						<button
							key={key}
							type="button"
							role="tab"
							aria-selected={tab === key}
							className={`fd-tab${tab === key ? " is-active" : ""}`}
							onClick={() => setTab(key)}
						>
							{label}
						</button>
					))}
				</div>
				<div className="fd-actions">
					<button
						type="button"
						className="fd-btn"
						onClick={() => navigate({ view: "page", name: "rooms" })}
					>
						Swarm Rooms
					</button>
					<button
						type="button"
						className="fd-btn"
						aria-label="Refresh Flight Deck"
						title="Refresh"
						onClick={() => void loadAll()}
					>
						<RefreshCwIcon className="size-3.5" aria-hidden="true" />
						<span>Refresh</span>
					</button>
				</div>
			</div>

			{loading ? (
				<div className="fd-card" role="status">
					Loading Flight Deck…
				</div>
			) : tab === "lanes" ? (
				<>
					<div className="fd-toolbar">
						<span className="fd-muted">
							Atomic task DAGs (<code>lane:&lt;slug&gt;</code>) with lease
							recovery and owned files.
						</span>
						<button
							type="button"
							className="fd-btn is-primary"
							onClick={() => setShowNewLane((v) => !v)}
						>
							<PlusIcon className="size-3.5" aria-hidden="true" />
							<span>New lane</span>
						</button>
					</div>
					{showNewLane && (
						<form className="fd-form" onSubmit={(e) => void createLane(e)}>
							<div className="fd-form-row">
								<label className="fd-label">
									Slug
									<input
										type="text"
										className="fd-input"
										placeholder="auth-migration"
										value={laneSlug}
										onChange={(e) => setLaneSlug(e.target.value)}
										required
									/>
								</label>
								<label className="fd-label">
									Title
									<input
										type="text"
										className="fd-input"
										placeholder="Auth Migration Lane"
										value={laneTitle}
										onChange={(e) => setLaneTitle(e.target.value)}
										required
									/>
								</label>
							</div>
							<div className="fd-form-row">
								<label className="fd-label">
									Goal
									<input
										type="text"
										className="fd-input"
										placeholder="Coordinate token refresh and worktree merges"
										value={laneGoal}
										onChange={(e) => setLaneGoal(e.target.value)}
									/>
								</label>
								<label className="fd-label">
									Linked room (optional)
									<input
										type="text"
										className="fd-input"
										placeholder="swarm-auth-migration"
										value={laneRoom}
										onChange={(e) => setLaneRoom(e.target.value)}
									/>
								</label>
							</div>
							<div className="fd-actions">
								<button
									type="submit"
									className="fd-btn is-primary"
									disabled={busy}
								>
									Create lane
								</button>
								<button
									type="button"
									className="fd-btn"
									onClick={() => setShowNewLane(false)}
								>
									Cancel
								</button>
							</div>
						</form>
					)}

					<div className="fd-split">
						<section className="fd-list" aria-label="Task lanes">
							{lanes.length === 0 ? (
								<div className="fd-card fd-muted">No task lanes yet.</div>
							) : (
								lanes.map((l) => (
									<button
										key={l.slug}
										type="button"
										data-lane-slug={l.slug}
										className={`fd-card fd-lane-item${activeSlug === l.slug ? " is-selected" : ""}`}
										onClick={() => void selectLane(l.slug)}
									>
										<div className="fd-card-head">
											<span className="fd-title">lane:{l.slug}</span>
											<span className="fd-pill ok">
												{l.counts.done}/{l.counts.total} done
											</span>
										</div>
										<div className="fd-sub">{l.title}</div>
										<div className="fd-pills">
											{l.counts.claimed > 0 && (
												<span className="fd-pill busy">
													{l.counts.claimed} active
												</span>
											)}
											{l.counts.pending > 0 && (
												<span className="fd-pill">
													{l.counts.pending} pending
												</span>
											)}
											{l.counts.failed > 0 && (
												<span className="fd-pill err">
													{l.counts.failed} failed
												</span>
											)}
										</div>
									</button>
								))
							)}
						</section>

						<section className="fd-list" aria-label="Selected lane tasks">
							{!detail ? (
								<div className="fd-card fd-muted">
									Pick a lane or create one to inspect tasks.
								</div>
							) : (
								<div className="fd-card">
									<div className="fd-card-head">
										<div>
											<div className="fd-title">{detail.lane.title}</div>
											{detail.lane.goal && (
												<div className="fd-sub">{detail.lane.goal}</div>
											)}
										</div>
										<button
											type="button"
											className="fd-btn is-primary"
											onClick={() => setShowAddTask((v) => !v)}
										>
											<PlusIcon className="size-3.5" aria-hidden="true" />
											<span>Add task</span>
										</button>
									</div>

									{showAddTask && (
										<form className="fd-form" onSubmit={(e) => void addTask(e)}>
											<div className="fd-form-row">
												<label className="fd-label">
													Task title
													<input
														type="text"
														className="fd-input"
														placeholder="Implement passkey check"
														value={taskTitle}
														onChange={(e) => setTaskTitle(e.target.value)}
														required
													/>
												</label>
												<label className="fd-label">
													Priority
													<input
														type="number"
														className="fd-input"
														value={taskPriority}
														onChange={(e) => setTaskPriority(e.target.value)}
													/>
												</label>
											</div>
											<div className="fd-form-row">
												<label className="fd-label">
													Dependencies (comma-separated task IDs)
													<input
														type="text"
														className="fd-input"
														placeholder="t_setup, t_types"
														value={taskDeps}
														onChange={(e) => setTaskDeps(e.target.value)}
													/>
												</label>
												<label className="fd-label">
													Owned files (comma-separated paths)
													<input
														type="text"
														className="fd-input"
														placeholder="src/auth/refresh.ts, test/auth.test.ts"
														value={taskFiles}
														onChange={(e) => setTaskFiles(e.target.value)}
													/>
												</label>
											</div>
											<div className="fd-actions">
												<button
													type="submit"
													className="fd-btn is-primary"
													disabled={busy}
												>
													Save task
												</button>
												<button
													type="button"
													className="fd-btn"
													onClick={() => setShowAddTask(false)}
												>
													Cancel
												</button>
											</div>
										</form>
									)}

									{detail.tasks.length === 0 ? (
										<p className="fd-muted m-0">No tasks in this lane yet.</p>
									) : (
										TASK_GROUPS.map(({ status, label }) => {
											const group = detail.tasks.filter(
												(t) => t.status === status,
											);
											if (group.length === 0) return null;
											return (
												<section key={status} className="fd-list">
													<h2 className="fd-group-title">
														{label} ({group.length})
													</h2>
													{group.map((t) => (
														<div
															key={t.id}
															className="fd-task"
															data-task-id={t.id}
														>
															<div className="fd-card-head">
																<div>
																	<span className="fd-title">{t.title}</span>{" "}
																	<span className="fd-muted">({t.id})</span>
																</div>
																<span
																	className={`fd-pill ${pillTone(t.status)}`}
																>
																	{t.status}
																</span>
															</div>
															{t.description && (
																<div className="fd-sub">{t.description}</div>
															)}
															<div className="fd-pills">
																<span className="fd-pill">p{t.priority}</span>
																{t.ownerName && (
																	<span className="fd-pill busy">
																		@{t.ownerName}
																	</span>
																)}
																{t.deps.map((d) => (
																	<span key={d} className="fd-pill">
																		dep:{d}
																	</span>
																))}
																{t.files.map((f) => (
																	<span key={f} className="fd-pill">
																		{f}
																	</span>
																))}
															</div>
															{(t.error || t.result) && (
																<div className="fd-sub">
																	{t.error
																		? `Error: ${t.error}`
																		: `Result: ${t.result}`}
																</div>
															)}
															<div className="fd-actions">
																{(t.status === "pending" ||
																	t.status === "claimed") && (
																	<button
																		type="button"
																		className="fd-btn"
																		onClick={() =>
																			void taskAction(t, "complete")
																		}
																	>
																		<CheckCircle2Icon
																			className="size-3.5"
																			aria-hidden="true"
																		/>
																		<span>Done</span>
																	</button>
																)}
																{t.status !== "pending" && (
																	<button
																		type="button"
																		className="fd-btn"
																		onClick={() =>
																			void taskAction(t, "requeue")
																		}
																	>
																		<RotateCcwIcon
																			className="size-3.5"
																			aria-hidden="true"
																		/>
																		<span>Requeue</span>
																	</button>
																)}
																{t.status !== "done" &&
																	t.status !== "cancelled" && (
																		<button
																			type="button"
																			className="fd-btn"
																			onClick={() =>
																				void taskAction(t, "cancel")
																			}
																		>
																			<XCircleIcon
																				className="size-3.5"
																				aria-hidden="true"
																			/>
																			<span>Cancel</span>
																		</button>
																	)}
															</div>
														</div>
													))}
												</section>
											);
										})
									)}
								</div>
							)}
						</section>
					</div>
				</>
			) : tab === "schedules" ? (
				<>
					<div className="fd-toolbar">
						<span className="fd-muted">
							Cron triggers &amp; agent heartbeats (skips busy targets
							automatically).
						</span>
						<button
							type="button"
							className="fd-btn is-primary"
							onClick={() => setShowNewSched((v) => !v)}
						>
							<PlusIcon className="size-3.5" aria-hidden="true" />
							<span>New schedule</span>
						</button>
					</div>
					{showNewSched && (
						<form className="fd-form" onSubmit={(e) => void createSchedule(e)}>
							<div className="fd-form-row">
								<label className="fd-label">
									Name
									<input
										type="text"
										className="fd-input"
										placeholder="Swarm stall check"
										value={schedName}
										onChange={(e) => setSchedName(e.target.value)}
										required
									/>
								</label>
								<label className="fd-label">
									Kind
									<select
										className="fd-input"
										value={schedKind}
										onChange={(e) =>
											setSchedKind(
												e.target.value === "cron" ? "cron" : "heartbeat",
											)
										}
									>
										<option value="heartbeat">Heartbeat</option>
										<option value="cron">Cron</option>
									</select>
								</label>
								{schedKind === "cron" ? (
									<label className="fd-label">
										Cron expression
										<input
											type="text"
											className="fd-input"
											value={schedExpr}
											onChange={(e) => setSchedExpr(e.target.value)}
											required
										/>
									</label>
								) : (
									<label className="fd-label">
										Interval (seconds)
										<input
											type="number"
											min={10}
											max={86400}
											className="fd-input"
											value={schedSec}
											onChange={(e) => setSchedSec(e.target.value)}
											required
										/>
									</label>
								)}
							</div>
							<div className="fd-form-row">
								<label className="fd-label">
									Target address
									<input
										type="text"
										className="fd-input"
										value={schedTarget}
										onChange={(e) => setSchedTarget(e.target.value)}
										required
									/>
								</label>
								<label className="fd-label">
									Prompt
									<input
										type="text"
										className="fd-input"
										value={schedPrompt}
										onChange={(e) => setSchedPrompt(e.target.value)}
									/>
								</label>
							</div>
							<div className="fd-actions">
								<button
									type="submit"
									className="fd-btn is-primary"
									disabled={busy}
								>
									Save schedule
								</button>
								<button
									type="button"
									className="fd-btn"
									onClick={() => setShowNewSched(false)}
								>
									Cancel
								</button>
							</div>
						</form>
					)}

					<div className="fd-list">
						{schedules.length === 0 ? (
							<div className="fd-card fd-muted">No schedules configured.</div>
						) : (
							schedules.map((s) => (
								<div key={s.id} className="fd-card" data-schedule-id={s.id}>
									<div className="fd-card-head">
										<div>
											<div className="fd-title">{s.name}</div>
											<div className="fd-sub">
												{s.kind === "cron"
													? `cron "${s.expr}"`
													: `every ${s.intervalSec}s`}{" "}
												· target <code>{s.target}</code>
											</div>
										</div>
										<div className="fd-pills">
											<span className={`fd-pill ${pillTone(s.status)}`}>
												{s.status}
											</span>
											{s.lastStatus && (
												<span className={`fd-pill ${pillTone(s.lastStatus)}`}>
													last: {s.lastStatus}
												</span>
											)}
										</div>
									</div>
									<div className="fd-sub">{s.prompt}</div>
									<div className="fd-sub">
										{s.lastRunAt
											? `Last run ${ago(s.lastRunAt)}`
											: "Never run yet"}
										{s.nextRunAt
											? ` · Next ${new Date(s.nextRunAt).toLocaleTimeString()}`
											: ""}
									</div>
									<div className="fd-actions">
										<button
											type="button"
											className="fd-btn"
											onClick={() =>
												void actSchedule(
													{
														action: s.status === "active" ? "pause" : "resume",
														id: s.id,
													},
													`/schedules/${encodeURIComponent(s.id)}/action`,
													"POST",
													s.status === "active"
														? `Paused ${s.name}`
														: `Resumed ${s.name}`,
												)
											}
										>
											{s.status === "active" ? (
												<>
													<PauseIcon className="size-3.5" aria-hidden="true" />
													<span>Pause</span>
												</>
											) : (
												<>
													<PlayIcon className="size-3.5" aria-hidden="true" />
													<span>Resume</span>
												</>
											)}
										</button>
										<button
											type="button"
											className="fd-btn is-primary"
											onClick={() =>
												void actSchedule(
													{ action: "trigger", id: s.id },
													`/schedules/${encodeURIComponent(s.id)}/action`,
													"POST",
													`Triggered ${s.name}`,
												)
											}
										>
											<ClockIcon className="size-3.5" aria-hidden="true" />
											<span>Run now</span>
										</button>
										<button
											type="button"
											className="fd-btn"
											onClick={() => void toggleRuns(s.id)}
										>
											Runs
										</button>
										<button
											type="button"
											className="fd-btn is-danger"
											aria-label={`Delete ${s.name}`}
											onClick={() =>
												void actSchedule(
													{ action: "delete", id: s.id },
													`/schedules/${encodeURIComponent(s.id)}`,
													"DELETE",
													`Deleted ${s.name}`,
												)
											}
										>
											<Trash2Icon className="size-3.5" aria-hidden="true" />
											<span>Delete</span>
										</button>
									</div>
									{expandedSched === s.id && (
										<div className="fd-list">
											{(runsBySched[s.id] ?? []).length === 0 ? (
												<div className="fd-muted">No runs recorded yet.</div>
											) : (
												(runsBySched[s.id] ?? []).map((r) => (
													<div key={r.id} className="fd-task">
														<div className="fd-card-head">
															<span className={`fd-pill ${pillTone(r.status)}`}>
																{r.status}
															</span>
															<span className="fd-muted">
																{ago(r.startedAt)}
															</span>
														</div>
														{r.detail && (
															<div className="fd-sub">{r.detail}</div>
														)}
													</div>
												))
											)}
										</div>
									)}
								</div>
							))
						)}
					</div>
				</>
			) : (
				<>
					<div className="fd-muted">
						Durable TypeScript/JS workflow scripts stored in{" "}
						<code>~/.local/state/pulsar/workflows/</code> (outside project
						repos).
					</div>
					<div className="fd-list">
						{workflows.length === 0 ? (
							<div className="fd-card fd-muted">
								No workflow scripts saved yet.
							</div>
						) : (
							workflows.map((w) => (
								<div
									key={w.name}
									className="fd-card"
									data-workflow-name={w.name}
								>
									<div className="fd-card-head">
										<div>
											<div className="fd-title">workflow:{w.name}</div>
											{w.description && (
												<div className="fd-sub">{w.description}</div>
											)}
											<div className="fd-muted">{w.path}</div>
										</div>
										<button
											type="button"
											className="fd-btn is-primary"
											disabled={busy}
											onClick={() => void runWorkflow(w.name)}
										>
											<WorkflowIcon className="size-3.5" aria-hidden="true" />
											<span>Run</span>
										</button>
									</div>
								</div>
							))
						)}
					</div>
					{wfRuns.length > 0 && (
						<section className="fd-list" aria-label="Workflow runs">
							<h2 className="fd-group-title">
								Recent runs ({plural(wfRuns.length, "run")})
							</h2>
							{wfRuns.map((r) => (
								<div key={r.id} className="fd-card">
									<div className="fd-card-head">
										<div>
											<span className="fd-title">workflow:{r.name}</span>{" "}
											<span className="fd-muted">({r.id})</span>
										</div>
										<span className={`fd-pill ${pillTone(r.status)}`}>
											{r.status}{" "}
											{r.exitCode !== null ? `· exit ${r.exitCode}` : ""}
										</span>
									</div>
									<div className="fd-muted">Started {ago(r.startedAt)}</div>
									{(r.stdout || r.stderr) && (
										<pre className="fd-output">
											{(r.stdout || r.stderr).trim()}
										</pre>
									)}
								</div>
							))}
						</section>
					)}
				</>
			)}
		</div>
	);
});

export const FlightDeckDesktop = observer(function FlightDeckDesktop({
	params,
}: PageProps) {
	const rawTab = params?.tab;
	const initialTab: Tab | undefined =
		rawTab === "schedules" || rawTab === "workflows" || rawTab === "lanes"
			? rawTab
			: undefined;
	return (
		<main className="fd-page" aria-label="Flight Deck">
			<header className="fd-head">
				<div className="fd-head-top">
					<h1>Flight Deck</h1>
					<span className="fd-muted">
						Task lanes, durable workflows &amp; scheduled heartbeats
					</span>
				</div>
			</header>
			<FlightDeckBody initialTab={initialTab} />
		</main>
	);
});

export const FlightDeckPhone = observer(function FlightDeckPhone({
	params,
}: PageProps) {
	const rawTab = params?.tab;
	const initialTab: Tab | undefined =
		rawTab === "schedules" || rawTab === "workflows" || rawTab === "lanes"
			? rawTab
			: undefined;
	return (
		<PageShell
			title="Flight Deck"
			route={{ view: "page", name: "flightdeck" }}
			testId="flightdeck-phone"
		>
			<FlightDeckBody initialTab={initialTab} mobile />
		</PageShell>
	);
});

export default FlightDeckDesktop;
