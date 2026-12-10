import {
	ClockIcon,
	PauseIcon,
	PlayIcon,
	PlusIcon,
	Trash2Icon,
} from "lucide-react";
import { type FormEvent, useState } from "react";
import { api, errorText, ProveCancelled, request } from "../../api/client.ts";
import type { ScheduleInfo, ScheduleRunInfo } from "../../api/types.ts";
import { ago } from "../../ds/index.ts";
import { showToast } from "../../lib/store.ts";
import { pillTone } from "./LanesTab.tsx";

export function SchedulesTab({
	schedules,
	busy,
	setBusy,
	loadAll,
}: {
	schedules: ScheduleInfo[];
	busy: boolean;
	setBusy: (b: boolean) => void;
	loadAll: () => Promise<void>;
}) {
	const [runsBySched, setRunsBySched] = useState<
		Record<string, ScheduleRunInfo[]>
	>({});
	const [expandedSched, setExpandedSched] = useState<string | null>(null);
	const [showNewSched, setShowNewSched] = useState(false);
	const [schedName, setSchedName] = useState("");
	const [schedKind, setSchedKind] = useState<"cron" | "heartbeat">("heartbeat");
	const [schedExpr, setSchedExpr] = useState("*/15 * * * *");
	const [schedSec, setSchedSec] = useState("120");
	const [schedTarget, setSchedTarget] = useState("select:role=worker");
	const [schedPrompt, setSchedPrompt] = useState(
		"Report blocked work or claim the next ready task.",
	);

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
				showToast(errorText(e, "Schedule action failed."), "warn");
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
			showToast(errorText(e, "Failed to load schedule runs."), "warn");
		}
	}

	return (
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
									setSchedKind(e.target.value === "cron" ? "cron" : "heartbeat")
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
						<button type="submit" className="fd-btn is-primary" disabled={busy}>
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
								{s.lastRunAt ? `Last run ${ago(s.lastRunAt)}` : "Never run yet"}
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
													<span className="fd-muted">{ago(r.startedAt)}</span>
												</div>
												{r.detail && <div className="fd-sub">{r.detail}</div>}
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
	);
}
