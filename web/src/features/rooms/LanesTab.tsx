import {
	CheckCircle2Icon,
	PlusIcon,
	RotateCcwIcon,
	XCircleIcon,
} from "lucide-react";
import { type FormEvent, type ReactNode, useId, useState } from "react";
import { api, request } from "../../api/client.ts";
import type {
	LaneDetail,
	LaneSummary,
	LaneTaskInfo,
	LaneTaskStatus,
	RoomSummary,
} from "../../api/types.ts";
import { apiErrorText, EmptyState, Select } from "../../ds/index.ts";
import { sentence, slugify } from "../../lib/format.ts";
import { navigate } from "../../lib/router.ts";
import { can, showToast } from "../../lib/store.ts";
import { useFlightDeckAction } from "./FlightDeckBody.tsx";

export const TASK_GROUPS: { status: LaneTaskStatus; label: string }[] = [
	{ status: "pending", label: "Pending" },
	{ status: "claimed", label: "In progress" },
	{ status: "done", label: "Done" },
	{ status: "failed", label: "Failed" },
	{ status: "cancelled", label: "Cancelled" },
];

const TASK_DONE = {
	complete: (title: string) => `Marked “${title}” done`,
	requeue: (title: string) => `Moved “${title}” back to pending`,
	cancel: (title: string) => `Cancelled “${title}”`,
};
const TASK_WHAT = {
	complete: "mark the task done",
	requeue: "move the task back to pending",
	cancel: "cancel the task",
};

export function runLabel(status: string) {
	return status === "ok" ? "OK" : sentence(status.replaceAll("_", " "));
}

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

export function FdForm({
	onSubmit,
	onCancel,
	submitLabel,
	busy,
	children,
}: {
	onSubmit: (e: FormEvent) => void;
	onCancel: () => void;
	submitLabel: string;
	busy: boolean;
	children: ReactNode;
}) {
	return (
		<form className="fd-card fd-form" onSubmit={onSubmit}>
			{children}
			<div className="fd-actions">
				<button type="submit" className="ds-btn is-primary" disabled={busy}>
					{submitLabel}
				</button>
				<button type="button" className="ds-btn" onClick={onCancel}>
					Cancel
				</button>
			</div>
		</form>
	);
}

const LANE_FIELDS = [
	["title", "Title", "Auth migration", true],
	["goal", "Goal", "Coordinate token refresh and worktree merges", false],
] as const;

const TASK_FIELDS = [
	["title", "Task title", "text", "Implement passkey check", true],
	["priority", "Priority (higher runs first)", "number", "", false],
	[
		"files",
		"Owned files (comma-separated paths)",
		"text",
		"src/auth/refresh.ts, test/auth.test.ts",
		false,
	],
] as const;

export function LanesTab({
	group,
	groups,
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
	group?: string;
	/** Known groups, for titles and the linked-group picker. */
	groups: RoomSummary[];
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
	const uid = useId();
	const [firstTask, setFirstTask] = useState("");
	const [showNewLane, setShowNewLane] = useState(false);
	const [laneForm, setLaneForm] = useState({
		title: "",
		goal: "",
		room: group ?? "",
	});
	const [showAddTask, setShowAddTask] = useState(false);
	const [taskForm, setTaskForm] = useState({
		title: "",
		files: "",
		priority: "10",
	});
	const [taskDeps, setTaskDeps] = useState<string[]>([]);
	const groupTitle = (slug: string | null) =>
		groups.find((g) => g.slug === slug)?.title;

	async function selectLane(slug: string) {
		activeSlugRef.current = slug;
		setActiveSlug(slug);
		try {
			const d = await request<LaneDetail>(`/lanes/${encodeURIComponent(slug)}`);
			if (activeSlugRef.current === slug) setDetail(d);
		} catch (e) {
			showToast(apiErrorText(e, "load the list"), "warn");
		}
	}

	const runAction = useFlightDeckAction(busy, setBusy, loadAll);
	const actLane = (
		payload: Record<string, unknown>,
		path: string,
		okMsg: string,
		what: string,
		known?: (e: unknown) => string | undefined,
	) =>
		runAction(
			() => api.actPost("lanes.manage", {}, path, payload),
			okMsg,
			what,
			known,
		);

	async function startTasks(e: FormEvent) {
		e.preventDefault();
		if (!group || !firstTask.trim() || busy) return;
		const slug = `tasks-${group}`.slice(0, 64);
		const result = await actLane(
			{
				action: "create",
				slug,
				title: groupTitle(group) ?? group,
				roomSlug: group,
				tasks: [{ title: firstTask.trim() }],
			},
			"/lanes",
			"Added the task",
			"add the task",
		);
		if (result) setFirstTask("");
	}
	async function createLane(e: FormEvent) {
		e.preventDefault();
		// The address comes from the title; a number keeps it unique.
		const title = laneForm.title.trim();
		if (!title) return;
		// A title in another script gets a made-up address.
		const base =
			slugify(title, { allowUnderscore: true }).slice(0, 60) ||
			`list-${Date.now().toString(36)}`;
		let cleanSlug = base;
		for (let n = 2; lanes.some((l) => l.slug === cleanSlug); n++)
			cleanSlug = `${base}-${n}`;
		activeSlugRef.current = cleanSlug;
		setActiveSlug(cleanSlug);
		const created = await actLane(
			{
				action: "create",
				slug: cleanSlug,
				title,
				...(laneForm.goal.trim() ? { goal: laneForm.goal.trim() } : {}),
				...(laneForm.room.trim() ? { roomSlug: laneForm.room.trim() } : {}),
			},
			"/lanes",
			`Created the list “${title}”`,
			"create the list",
			(e) =>
				(e as { status?: number } | null)?.status === 409
					? "A list with this title already exists. Choose another title."
					: undefined,
		);
		if (!created) return;
		setLaneForm({ title: "", goal: "", room: group ?? "" });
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
		const deps = taskDeps.filter((id) =>
			detail?.tasks.some((t) => t.id === id),
		);
		const files = split(taskForm.files);
		const added = await actLane(
			{
				action: "add_tasks",
				slug: activeSlug,
				tasks: [
					{
						title: taskForm.title.trim(),
						priority: Number(taskForm.priority) || 0,
						...(deps.length ? { deps } : {}),
						...(files.length ? { files } : {}),
					},
				],
			},
			`/lanes/${encodeURIComponent(activeSlug)}/tasks`,
			"Added the task",
			"add the task",
		);
		if (!added) return;
		setTaskForm({ title: "", files: "", priority: "10" });
		setTaskDeps([]);
		setShowAddTask(false);
	}

	const taskAction = (
		t: LaneTaskInfo,
		action: "complete" | "requeue" | "cancel",
	) =>
		actLane(
			{ action, taskId: t.id },
			`/lanes/tasks/${encodeURIComponent(t.id)}/action`,
			TASK_DONE[action](t.title),
			TASK_WHAT[action],
		);

	return (
		<>
			<div className="flex items-center justify-between gap-2 flex-wrap min-w-0">
				<span className="ds-muted min-w-0">
					Track assignments and dependencies.
				</span>
				<button
					type="button"
					className="ds-btn is-primary"
					onClick={() => setShowNewLane((v) => !v)}
				>
					<PlusIcon className="size-3.5" aria-hidden="true" />
					<span>New list</span>
				</button>
			</div>
			{group && !lanes.length && !showNewLane && (
				<form className="fd-card ds-row flex-wrap gap-2" onSubmit={startTasks}>
					<input
						required
						maxLength={200}
						className="ds-input flex-[1_1_10rem] min-w-0"
						aria-label="First task"
						placeholder="What needs to be done?"
						value={firstTask}
						onChange={(e) => setFirstTask(e.target.value)}
					/>
					<button
						type="submit"
						disabled={busy || !firstTask.trim()}
						className="ds-btn is-primary"
					>
						Add task
					</button>
				</form>
			)}
			{showNewLane && (
				<FdForm
					onSubmit={(e) => void createLane(e)}
					onCancel={() => setShowNewLane(false)}
					submitLabel="Create list"
					busy={busy}
				>
					<div className="fd-form-row">
						{LANE_FIELDS.map(([key, label, placeholder, req]) => (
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
						{!group && groups.length > 0 && (
							<label className="ds-field" htmlFor={`${uid}-group`}>
								Linked group (optional)
								<Select
									id={`${uid}-group`}
									wrapClassName="w-full"
									value={laneForm.room}
									onChange={(e) =>
										setLaneForm((f) => ({ ...f, room: e.target.value }))
									}
								>
									<option value="">None</option>
									{groups.map((g) => (
										<option key={g.slug} value={g.slug}>
											{g.title}
										</option>
									))}
								</Select>
							</label>
						)}
					</div>
				</FdForm>
			)}

			<div className="fd-split">
				<section className="ds-stack gap-2" aria-label="Task lists">
					{lanes.length === 0 ? (
						<EmptyState text="No task lists yet." />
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
									<span className="fd-title">{l.title}</span>
									<span className="ds-pill ds-tone-ok">
										{l.counts.done}/{l.counts.total} done
									</span>
								</div>
								{(l.roomSlug || l.goal) && (
									<div className="fd-sub">
										{l.roomSlug
											? `Group · ${groupTitle(l.roomSlug) ?? "linked"}`
											: l.goal}
									</div>
								)}
								<progress
									className="fd-progress"
									aria-label={`${l.title} tasks completed`}
									value={l.counts.done}
									max={l.counts.total || 1}
								/>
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

				<section className="ds-stack gap-2" aria-label="Selected tasks">
					{!detail || detail.lane.slug !== activeSlug ? (
						<div className="fd-card ds-muted">Choose a list to see tasks.</div>
					) : (
						<div className="fd-card">
							<div className="fd-card-head">
								<div>
									<div className="fd-title">{detail.lane.title}</div>
									{!group && detail.lane.roomSlug && can("rooms") && (
										<button
											type="button"
											className="ds-btn is-sm"
											onClick={() =>
												navigate({
													view: "page",
													name: "rooms",
													arg: detail.lane.roomSlug ?? undefined,
												})
											}
										>
											Open group
										</button>
									)}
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
								<FdForm
									onSubmit={(e) => void addTask(e)}
									onCancel={() => setShowAddTask(false)}
									submitLabel="Save task"
									busy={busy}
								>
									<div className="fd-form-row">
										{TASK_FIELDS.map(([key, label, type, placeholder, req]) => (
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
									{detail.tasks.length > 0 && (
										<fieldset className="fd-deps">
											<legend>Starts after (optional)</legend>
											{detail.tasks.map((t) => (
												<label key={t.id}>
													<input
														type="checkbox"
														checked={taskDeps.includes(t.id)}
														onChange={(e) =>
															setTaskDeps((cur) =>
																e.target.checked
																	? [...cur, t.id]
																	: cur.filter((id) => id !== t.id),
															)
														}
													/>
													<span>{t.title}</span>
												</label>
											))}
										</fieldset>
									)}
								</FdForm>
							)}

							{detail.tasks.length === 0 ? (
								<p className="ds-muted m-0">No tasks in this list yet.</p>
							) : (
								TASK_GROUPS.map(({ status, label }) => {
									const group = detail.tasks.filter((t) => t.status === status);
									if (!group.length) return null;
									return (
										<section key={status} className="ds-stack gap-2">
											<h2 className="ds-label-cap m-0">
												{label} ({group.length})
											</h2>
											{group.map((t) => (
												<div
													key={t.id}
													className="fd-task"
													data-state={t.status}
													data-task-id={t.id}
												>
													<div className="fd-card-head">
														<div>
															<span className="fd-title">{t.title}</span>
														</div>
														<span className={pillTone(t.status)}>{label}</span>
													</div>
													{t.description && (
														<div className="fd-sub">{t.description}</div>
													)}
													{(t.ownerName ||
														t.deps.length > 0 ||
														t.files.length > 0) && (
														<div className="fd-pills">
															{t.ownerName && (
																<span className="ds-pill ds-tone-busy">
																	@{t.ownerName}
																</span>
															)}
															{t.deps.map((d) => (
																<span key={d} className="ds-pill">
																	After:{" "}
																	{detail.tasks.find((x) => x.id === d)
																		?.title ?? "another task"}
																</span>
															))}
															{t.files.map((f) => (
																<span key={f} className="ds-pill">
																	{f}
																</span>
															))}
														</div>
													)}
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
