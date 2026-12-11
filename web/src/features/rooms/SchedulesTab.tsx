import {
	ClockIcon,
	PauseIcon,
	PlayIcon,
	PlusIcon,
	Trash2Icon,
} from "lucide-react";
import { type FormEvent, useState } from "react";
import { api, errorText, request } from "../../api/client.ts";
import type { ScheduleInfo, ScheduleRunInfo } from "../../api/types.ts";
import { ago } from "../../ds/index.ts";
import { showToast } from "../../lib/store.ts";
import { useFlightDeckAction } from "./FlightDeckBody.tsx";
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

	const runAction = useFlightDeckAction(busy, setBusy, loadAll);
	function actSchedule(
		payload: Record<string, unknown>,
		path: string,
		method: "POST" | "DELETE",
		okMsg: string,
	) {
		return runAction(
			() => api.actPost("schedules.manage", {}, path, payload, { method }),
			okMsg,
			"Schedule action failed.",
		);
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
			<div className="flex items-center justify-between gap-2 flex-wrap">
				<span className="ds-muted">
					Cron triggers &amp; agent heartbeats (skips busy targets
					automatically).
				</span>
				<button
					type="button"
					className="ds-btn is-primary"
					onClick={() => setShowNewSched((v) => !v)}
				>
					<PlusIcon className="size-3.5" aria-hidden="true" />
					<span>New schedule</span>
				</button>
			</div>
			{showNewSched && (
				<form className="fd-card" onSubmit={(e) => void createSchedule(e)}>
					<div className="fd-form-row">
						<label className="ds-field">
							Name
							<input
								type="text"
								className="ds-input"
								placeholder="Swarm stall check"
								value={schedName}
								onChange={(e) => setSchedName(e.target.value)}
								required
							/>
						</label>
						<label className="ds-field">
							Kind
							<select
								className="ds-input"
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
							<label className="ds-field">
								Cron expression
								<input
									type="text"
									className="ds-input"
									value={schedExpr}
									onChange={(e) => setSchedExpr(e.target.value)}
									required
								/>
							</label>
						) : (
							<label className="ds-field">
								Interval (seconds)
								<input
									type="number"
									min={10}
									max={86400}
									className="ds-input"
									value={schedSec}
									onChange={(e) => setSchedSec(e.target.value)}
									required
								/>
							</label>
						)}
					</div>
					<div className="fd-form-row">
						<label className="ds-field">
							Target address
							<input
								type="text"
								className="ds-input"
								value={schedTarget}
								onChange={(e) => setSchedTarget(e.target.value)}
								required
							/>
						</label>
						<label className="ds-field">
							Prompt
							<input
								type="text"
								className="ds-input"
								value={schedPrompt}
								onChange={(e) => setSchedPrompt(e.target.value)}
							/>
						</label>
					</div>
					<div className="fd-actions">
						<button type="submit" className="ds-btn is-primary" disabled={busy}>
							Save schedule
						</button>
						<button
							type="button"
							className="ds-btn"
							onClick={() => setShowNewSched(false)}
						>
							Cancel
						</button>
					</div>
				</form>
			)}

			<div className="ds-stack gap-2">
				{schedules.length === 0 ? (
					<div className="fd-card ds-muted">No schedules configured.</div>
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
									<span className={pillTone(s.status)}>{s.status}</span>
									{s.lastStatus && (
										<span className={pillTone(s.lastStatus)}>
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
									className="ds-btn"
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
									className="ds-btn is-primary"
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
									className="ds-btn"
									onClick={() => void toggleRuns(s.id)}
								>
									Runs
								</button>
								<button
									type="button"
									className="ds-btn is-danger"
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
								<div className="ds-stack gap-2">
									{(runsBySched[s.id] ?? []).length === 0 ? (
										<div className="ds-muted">No runs recorded yet.</div>
									) : (
										(runsBySched[s.id] ?? []).map((r) => (
											<div key={r.id} className="fd-task">
												<div className="fd-card-head">
													<span className={pillTone(r.status)}>{r.status}</span>
													<span className="ds-muted">{ago(r.startedAt)}</span>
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
