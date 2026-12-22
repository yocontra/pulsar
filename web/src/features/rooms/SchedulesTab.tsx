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
import { sentence } from "../../lib/format.ts";
import { showToast } from "../../lib/store.ts";
import { useFlightDeckAction } from "./FlightDeckBody.tsx";
import { FdForm, pillTone, runLabel } from "./LanesTab.tsx";

export function SchedulesTab({
	workflow,
	schedules,
	busy,
	setBusy,
	loadAll,
}: {
	workflow?: string;
	schedules: ScheduleInfo[];
	busy: boolean;
	setBusy: (b: boolean) => void;
	loadAll: () => Promise<void>;
}) {
	const [runsBySched, setRunsBySched] = useState<
		Record<string, ScheduleRunInfo[]>
	>({});
	const [expandedSched, setExpandedSched] = useState<string | null>(null);
	const [showNew, setShowNew] = useState(Boolean(workflow));
	const [name, setName] = useState(workflow ?? "");
	const [kind, setKind] = useState<"cron" | "heartbeat">("heartbeat");
	const [expr, setExpr] = useState("*/15 * * * *");
	const [sec, setSec] = useState("120");
	const [target, setTarget] = useState(workflow ? `workflow:${workflow}` : "");
	const [prompt, setPrompt] = useState(workflow ? `Run ${workflow}` : "");

	const runAction = useFlightDeckAction(busy, setBusy, loadAll);
	const actSchedule = (
		payload: Record<string, unknown>,
		path: string,
		method: "POST" | "DELETE",
		okMsg: string,
	) =>
		runAction(
			() => api.actPost("schedules.manage", {}, path, payload, { method }),
			okMsg,
			"Schedule action failed.",
		);

	async function createSchedule(e: FormEvent) {
		e.preventDefault();
		if (!name.trim() || !target.trim()) return;
		const created = await actSchedule(
			{
				action: "create",
				name: name.trim(),
				kind,
				...(kind === "cron"
					? { expr: expr.trim() }
					: { intervalSec: Math.max(10, Number(sec) || 60) }),
				target: target.trim(),
				prompt: prompt.trim(),
				skipIfBusy: true,
			},
			"/schedules",
			"POST",
			`Created schedule ${name.trim()}`,
		);
		if (!created) return;
		setName("");
		setShowNew(false);
		setTarget("");
		setPrompt("");
	}

	async function toggleRuns(id: string) {
		if (expandedSched === id) return setExpandedSched(null);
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
				<span className="ds-muted">Schedules skip busy agents.</span>
				<button
					type="button"
					className="ds-btn is-primary"
					onClick={() => setShowNew((v) => !v)}
				>
					<PlusIcon className="size-3.5" aria-hidden="true" />
					<span>New schedule</span>
				</button>
			</div>
			{showNew && (
				<FdForm
					onSubmit={(e) => void createSchedule(e)}
					onCancel={() => setShowNew(false)}
					submitLabel="Save schedule"
					busy={busy}
				>
					<div className="fd-form-row">
						<label className="ds-field">
							Name
							<input
								type="text"
								className="ds-input"
								placeholder="Swarm stall check"
								value={name}
								onChange={(e) => setName(e.target.value)}
								required
							/>
						</label>
						<label className="ds-field">
							Kind
							<select
								className="ds-input"
								value={kind}
								onChange={(e) =>
									setKind(e.target.value === "cron" ? "cron" : "heartbeat")
								}
							>
								<option value="heartbeat">Interval</option>
								<option value="cron">Cron</option>
							</select>
						</label>
						{kind === "cron" ? (
							<label className="ds-field">
								Cron expression
								<input
									type="text"
									className="ds-input"
									value={expr}
									onChange={(e) => setExpr(e.target.value)}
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
									value={sec}
									onChange={(e) => setSec(e.target.value)}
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
								placeholder="agent:name, room:group, workflow:name"
								value={target}
								onChange={(e) => setTarget(e.target.value)}
								required
							/>
						</label>
						<label className="ds-field">
							Prompt
							<input
								type="text"
								className="ds-input"
								value={prompt}
								onChange={(e) => setPrompt(e.target.value)}
							/>
						</label>
					</div>
				</FdForm>
			)}

			<div className="ds-stack gap-2">
				{schedules.length === 0 ? (
					<div className="fd-card ds-muted">No schedules configured.</div>
				) : (
					schedules.map((s) => {
						const active = s.status === "active";
						return (
							<div key={s.id} className="fd-card" data-schedule-id={s.id}>
								<div className="fd-card-head">
									<div>
										<div className="fd-title">{s.name}</div>
										<div className="fd-sub">
											{s.kind === "cron"
												? `Cron "${s.expr}"`
												: `Every ${s.intervalSec}s`}{" "}
											· Target <code>{s.target}</code>
										</div>
									</div>
									<div className="fd-pills">
										<span className={pillTone(s.status)}>
											{sentence(s.status)}
										</span>
										{s.lastStatus && (
											<span className={pillTone(s.lastStatus)}>
												Last run · {runLabel(s.lastStatus)}
											</span>
										)}
									</div>
								</div>
								<div className="fd-prompt">{s.prompt}</div>
								<div className="fd-sub">
									{s.lastRunAt ? `Last run ${ago(s.lastRunAt)}` : "No runs yet"}
									{s.nextRunAt
										? ` · Next ${new Date(s.nextRunAt).toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })}`
										: ""}
								</div>
								<div className="fd-actions">
									<button
										type="button"
										className="ds-btn"
										onClick={() =>
											void actSchedule(
												{ action: active ? "pause" : "resume", id: s.id },
												`/schedules/${encodeURIComponent(s.id)}/action`,
												"POST",
												active ? `Paused ${s.name}` : `Resumed ${s.name}`,
											)
										}
									>
										{active ? (
											<PauseIcon className="size-3.5" aria-hidden="true" />
										) : (
											<PlayIcon className="size-3.5" aria-hidden="true" />
										)}
										<span>{active ? "Pause" : "Resume"}</span>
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
										aria-expanded={expandedSched === s.id}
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
														<span className={pillTone(r.status)}>
															{runLabel(r.status)}
														</span>
														<span className="ds-muted">
															{sentence(ago(r.startedAt))}
														</span>
													</div>
													{r.detail && <div className="fd-sub">{r.detail}</div>}
												</div>
											))
										)}
									</div>
								)}
							</div>
						);
					})
				)}
			</div>
		</>
	);
}
