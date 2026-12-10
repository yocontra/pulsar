import {
	CheckCircle2Icon,
	PlusIcon,
	RotateCcwIcon,
	XCircleIcon,
} from "lucide-react";
import { type FormEvent, useState } from "react";
import { api, errorText, ProveCancelled, request } from "../../api/client.ts";
import type {
	LaneDetail,
	LaneSummary,
	LaneTaskInfo,
	LaneTaskStatus,
} from "../../api/types.ts";
import { showToast } from "../../lib/store.ts";

export const TASK_GROUPS: { status: LaneTaskStatus; label: string }[] = [
	{ status: "pending", label: "Pending" },
	{ status: "claimed", label: "In Progress" },
	{ status: "done", label: "Done" },
	{ status: "failed", label: "Failed" },
	{ status: "cancelled", label: "Cancelled" },
];

export function pillTone(status: string): string {
	if (status === "done" || status === "ok" || status === "active") return "ok";
	if (status === "claimed" || status === "running") return "busy";
	if (status === "failed" || status === "error" || status === "timeout")
		return "err";
	if (status === "paused" || status === "skipped") return "warn";
	return "";
}

export function LanesTab({
	lanes,
	activeSlug,
	detail,
	busy,
	setBusy,
	setDetail,
	setActiveSlug,
	activeSlugRef,
	loadAll,
}: {
	lanes: LaneSummary[];
	activeSlug: string | null;
	detail: LaneDetail | null;
	busy: boolean;
	setBusy: (b: boolean) => void;
	setDetail: (d: LaneDetail | null) => void;
	setActiveSlug: (s: string | null) => void;
	activeSlugRef: { current: string | null };
	loadAll: () => Promise<void>;
}) {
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

	async function selectLane(slug: string) {
		activeSlugRef.current = slug;
		setActiveSlug(slug);
		try {
			const d = await request<LaneDetail>(`/lanes/${encodeURIComponent(slug)}`);
			if (activeSlugRef.current === slug) setDetail(d);
		} catch (e) {
			showToast(errorText(e, "Failed to load lane."), "warn");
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
				showToast(errorText(e, "Lane action failed."), "warn");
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
		activeSlugRef.current = cleanSlug;
		setActiveSlug(cleanSlug);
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

	return (
		<>
			<div className="fd-toolbar">
				<span className="fd-muted">
					Atomic task DAGs (<code>lane:&lt;slug&gt;</code>) with lease recovery
					and owned files.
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
						<button type="submit" className="fd-btn is-primary" disabled={busy}>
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
										<span className="fd-pill">{l.counts.pending} pending</span>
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
									const group = detail.tasks.filter((t) => t.status === status);
									if (group.length === 0) return null;
									return (
										<section key={status} className="fd-list">
											<h2 className="fd-group-title">
												{label} ({group.length})
											</h2>
											{group.map((t) => (
												<div key={t.id} className="fd-task" data-task-id={t.id}>
													<div className="fd-card-head">
														<div>
															<span className="fd-title">{t.title}</span>{" "}
															<span className="fd-muted">({t.id})</span>
														</div>
														<span className={`fd-pill ${pillTone(t.status)}`}>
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
																onClick={() => void taskAction(t, "complete")}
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
																onClick={() => void taskAction(t, "requeue")}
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
																	onClick={() => void taskAction(t, "cancel")}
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
	);
}
