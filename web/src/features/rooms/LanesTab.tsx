import {
	CheckCircle2Icon,
	PlusIcon,
	RotateCcwIcon,
	XCircleIcon,
} from "lucide-react";
import { type FormEvent, useState } from "react";
import { api, errorText, request } from "../../api/client.ts";
import type {
	LaneDetail,
	LaneSummary,
	LaneTaskInfo,
	LaneTaskStatus,
} from "../../api/types.ts";
import { showToast } from "../../lib/store.ts";
import { useFlightDeckAction } from "./FlightDeckBody.tsx";

export const TASK_GROUPS: { status: LaneTaskStatus; label: string }[] = [
	{ status: "pending", label: "Pending" },
	{ status: "claimed", label: "In Progress" },
	{ status: "done", label: "Done" },
	{ status: "failed", label: "Failed" },
	{ status: "cancelled", label: "Cancelled" },
];

export function pillTone(status: string): string {
	if (status === "done" || status === "ok" || status === "active")
		return "ds-pill ds-tone-ok";
	if (status === "claimed" || status === "running")
		return "ds-pill ds-tone-busy";
	if (status === "failed" || status === "error" || status === "timeout")
		return "ds-pill ds-tone-danger";
	if (status === "paused" || status === "skipped")
		return "ds-pill ds-tone-warn";
	return "ds-pill";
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
	const [laneForm, setLaneForm] = useState({
		slug: "",
		title: "",
		goal: "",
		room: "",
	});
	const [showAddTask, setShowAddTask] = useState(false);
	const [taskForm, setTaskForm] = useState({
		title: "",
		deps: "",
		files: "",
		priority: "10",
	});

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

	const runAction = useFlightDeckAction(busy, setBusy, loadAll);
	function actLane(
		payload: Record<string, unknown>,
		path: string,
		okMsg: string,
	) {
		return runAction(
			() => api.actPost("lanes.manage", {}, path, payload),
			okMsg,
			"Lane action failed.",
		);
	}

	async function createLane(e: FormEvent) {
		e.preventDefault();
		const cleanSlug = laneForm.slug
			.trim()
			.toLowerCase()
			.replace(/[^a-z0-9_-]+/g, "-")
			.replace(/^-+|-+$/g, "");
		if (!cleanSlug || !laneForm.title.trim()) return;
		activeSlugRef.current = cleanSlug;
		setActiveSlug(cleanSlug);
		await actLane(
			{
				action: "create",
				slug: cleanSlug,
				title: laneForm.title.trim(),
				...(laneForm.goal.trim() ? { goal: laneForm.goal.trim() } : {}),
				...(laneForm.room.trim() ? { roomSlug: laneForm.room.trim() } : {}),
			},
			"/lanes",
			`Created lane:${cleanSlug}`,
		);
		setLaneForm({ slug: "", title: "", goal: "", room: "" });
		setShowNewLane(false);
	}

	async function addTask(e: FormEvent) {
		e.preventDefault();
		if (!activeSlug || !taskForm.title.trim()) return;
		const split = (v: string) =>
			v
				.split(",")
				.map((s) => s.trim())
				.filter(Boolean);
		const deps = split(taskForm.deps);
		const files = split(taskForm.files);
		const priority = Number(taskForm.priority) || 0;
		const tasks = [
			{
				title: taskForm.title.trim(),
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
		setTaskForm({ title: "", deps: "", files: "", priority: "10" });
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
			<div className="flex items-center justify-between gap-2 flex-wrap">
				<span className="ds-muted">
					Atomic task DAGs (<code>lane:&lt;slug&gt;</code>) with lease recovery
					and owned files.
				</span>
				<button
					type="button"
					className="ds-btn is-primary"
					onClick={() => setShowNewLane((v) => !v)}
				>
					<PlusIcon className="size-3.5" aria-hidden="true" />
					<span>New lane</span>
				</button>
			</div>
			{showNewLane && (
				<form className="fd-card" onSubmit={(e) => void createLane(e)}>
					<div className="fd-form-row">
						{(
							[
								["slug", "Slug", "auth-migration", true],
								["title", "Title", "Auth Migration Lane", true],
								[
									"goal",
									"Goal",
									"Coordinate token refresh and worktree merges",
									false,
								],
								[
									"room",
									"Linked room (optional)",
									"swarm-auth-migration",
									false,
								],
							] as const
						).map(([key, label, placeholder, req]) => (
							<label key={key} className="ds-field">
								{label}
								<input
									type="text"
									className="ds-input"
									placeholder={placeholder}
									value={laneForm[key]}
									onChange={(e) =>
										setLaneForm((f) => ({ ...f, [key]: e.target.value }))
									}
									required={req}
								/>
							</label>
						))}
					</div>
					<div className="fd-actions">
						<button type="submit" className="ds-btn is-primary" disabled={busy}>
							Create lane
						</button>
						<button
							type="button"
							className="ds-btn"
							onClick={() => setShowNewLane(false)}
						>
							Cancel
						</button>
					</div>
				</form>
			)}

			<div className="fd-split">
				<section className="ds-stack gap-2" aria-label="Task lanes">
					{lanes.length === 0 ? (
						<div className="fd-card ds-muted">No task lanes yet.</div>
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
									<span className="ds-pill ds-tone-ok">
										{l.counts.done}/{l.counts.total} done
									</span>
								</div>
								<div className="fd-sub">{l.title}</div>
								<div className="fd-pills">
									{l.counts.claimed > 0 && (
										<span className="ds-pill ds-tone-busy">
											{l.counts.claimed} active
										</span>
									)}
									{l.counts.pending > 0 && (
										<span className="ds-pill">{l.counts.pending} pending</span>
									)}
									{l.counts.failed > 0 && (
										<span className="ds-pill ds-tone-danger">
											{l.counts.failed} failed
										</span>
									)}
								</div>
							</button>
						))
					)}
				</section>

				<section className="ds-stack gap-2" aria-label="Selected lane tasks">
					{!detail ? (
						<div className="fd-card ds-muted">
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
									className="ds-btn is-primary"
									onClick={() => setShowAddTask((v) => !v)}
								>
									<PlusIcon className="size-3.5" aria-hidden="true" />
									<span>Add task</span>
								</button>
							</div>

							{showAddTask && (
								<form className="fd-card" onSubmit={(e) => void addTask(e)}>
									<div className="fd-form-row">
										{(
											[
												[
													"title",
													"Task title",
													"text",
													"Implement passkey check",
													true,
												],
												["priority", "Priority", "number", "", false],
												[
													"deps",
													"Dependencies (comma-separated task IDs)",
													"text",
													"t_setup, t_types",
													false,
												],
												[
													"files",
													"Owned files (comma-separated paths)",
													"text",
													"src/auth/refresh.ts, test/auth.test.ts",
													false,
												],
											] as const
										).map(([key, label, type, placeholder, req]) => (
											<label key={key} className="ds-field">
												{label}
												<input
													type={type}
													className="ds-input"
													placeholder={placeholder || undefined}
													value={taskForm[key]}
													onChange={(e) =>
														setTaskForm((f) => ({
															...f,
															[key]: e.target.value,
														}))
													}
													required={req}
												/>
											</label>
										))}
									</div>
									<div className="fd-actions">
										<button
											type="submit"
											className="ds-btn is-primary"
											disabled={busy}
										>
											Save task
										</button>
										<button
											type="button"
											className="ds-btn"
											onClick={() => setShowAddTask(false)}
										>
											Cancel
										</button>
									</div>
								</form>
							)}

							{detail.tasks.length === 0 ? (
								<p className="ds-muted m-0">No tasks in this lane yet.</p>
							) : (
								TASK_GROUPS.map(({ status, label }) => {
									const group = detail.tasks.filter((t) => t.status === status);
									if (group.length === 0) return null;
									return (
										<section key={status} className="ds-stack gap-2">
											<h2 className="ds-label-cap m-0">
												{label} ({group.length})
											</h2>
											{group.map((t) => (
												<div key={t.id} className="fd-task" data-task-id={t.id}>
													<div className="fd-card-head">
														<div>
															<span className="fd-title">{t.title}</span>{" "}
															<span className="ds-muted">({t.id})</span>
														</div>
														<span className={pillTone(t.status)}>
															{t.status}
														</span>
													</div>
													{t.description && (
														<div className="fd-sub">{t.description}</div>
													)}
													<div className="fd-pills">
														<span className="ds-pill">p{t.priority}</span>
														{t.ownerName && (
															<span className="ds-pill ds-tone-busy">
																@{t.ownerName}
															</span>
														)}
														{t.deps.map((d) => (
															<span key={d} className="ds-pill">
																dep:{d}
															</span>
														))}
														{t.files.map((f) => (
															<span key={f} className="ds-pill">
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
																className="ds-btn"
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
																className="ds-btn"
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
																	className="ds-btn"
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
