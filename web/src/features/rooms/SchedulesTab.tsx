import {
	ClockIcon,
	PauseIcon,
	PlayIcon,
	PlusIcon,
	Trash2Icon,
} from "lucide-react";
import { type FormEvent, useId, useState } from "react";
import { api, request } from "../../api/client.ts";
import type {
	AgentRow,
	LaneSummary,
	RoomSummary,
	ScheduleInfo,
	ScheduleRunInfo,
	WorkflowInfo,
} from "../../api/types.ts";
import {
	ago,
	confirmAction,
	EmptyState,
	ErrorState,
	harnessName,
	Select,
	stamp,
} from "../../ds/index.ts";
import { sentence } from "../../lib/format.ts";
import { everyText, targetText } from "./copy.ts";
import { useFlightDeckAction } from "./FlightDeckBody.tsx";
import { FdForm, pillTone, runLabel } from "./LanesTab.tsx";
import { knownAgents } from "./useRooms.ts";

export function SchedulesTab({
	workflow,
	schedules,
	workflows,
	groups,
	agents: fetchedAgents,
	taskLists,
	busy,
	setBusy,
	loadAll,
}: {
	workflow?: string;
	schedules: ScheduleInfo[];
	workflows: WorkflowInfo[];
	groups: RoomSummary[];
	agents: AgentRow[];
	taskLists: LaneSummary[];
	busy: boolean;
	setBusy: (b: boolean) => void;
	loadAll: () => Promise<void>;
}) {
	// Per schedule: not loaded (no entry), the runs, or the load error.
	const [runsBySched, setRunsBySched] = useState<
		Record<string, ScheduleRunInfo[] | { error: unknown }>
	>({});
	const uid = useId();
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
		what: string,
	) =>
		runAction(
			() => api.actPost("schedules.manage", {}, path, payload, { method }),
			okMsg,
			what,
		);

	const agents = knownAgents(fetchedAgents);
	const names = {
		agents: new Map(agents.map((a) => [a.id, a.name])),
		groups: new Map(groups.map((g) => [g.slug, g.title])),
		lists: new Map(taskLists.map((l) => [l.slug, l.title])),
	};
	const targetGroups = [
		{
			label: "Agents",
			options: agents.map((a) => ({
				value: `agent:${a.id}`,
				label: `${a.name} (${harnessName(a.harness)}) · ${a.machine}`,
			})),
		},
		{
			label: "Groups",
			options: groups.map((g) => ({ value: `room:${g.slug}`, label: g.title })),
		},
		{
			label: "Task lists",
			options: taskLists.map((l) => ({
				value: `lane:${l.slug}`,
				label: l.title,
			})),
		},
		{
			label: "Workflows",
			options: workflows.map((w) => ({
				value: `workflow:${w.name}`,
				label: w.name,
			})),
		},
	].filter((g) => g.options.length);
	const targetKnown = targetGroups.some((g) =>
		g.options.some((o) => o.value === target),
	);

	async function deleteSchedule(s: ScheduleInfo) {
		if (
			!(await confirmAction({
				title: `Delete schedule “${s.name}”?`,
				body: "It stops running. Its run history is removed.",
				confirmLabel: "Delete schedule",
				destructive: true,
			}))
		)
			return;
		await actSchedule(
			{ action: "delete", id: s.id },
			`/schedules/${encodeURIComponent(s.id)}`,
			"DELETE",
			`Deleted ${s.name}`,
			"delete the schedule",
		);
	}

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
			`Created the schedule “${name.trim()}”`,
			"create the schedule",
		);
		if (!created) return;
		setName("");
		setShowNew(false);
		setTarget("");
		setPrompt("");
	}

	const toggleRuns = (id: string) =>
		expandedSched === id ? setExpandedSched(null) : toggleRunsOpen(id);
	async function toggleRunsOpen(id: string) {
		setExpandedSched(id);
		setRunsBySched((cur) => {
			if (Array.isArray(cur[id]) || !cur[id]) return cur;
			const { [id]: _failed, ...rest } = cur;
			return rest;
		});
		try {
			const r = await request<{ items: ScheduleRunInfo[] }>(
				`/schedules/${encodeURIComponent(id)}/runs`,
			);
			setRunsBySched((cur) => ({ ...cur, [id]: r.items }));
		} catch (error) {
			setRunsBySched((cur) => ({ ...cur, [id]: { error } }));
		}
	}

	return (
		<>
			<div className="flex items-center justify-between gap-2 flex-wrap min-w-0">
				<span className="ds-muted min-w-0">Schedules skip busy agents.</span>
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
						<label className="ds-field" htmlFor={`${uid}-kind`}>
							Kind
							<Select
								id={`${uid}-kind`}
								wrapClassName="w-full"
								value={kind}
								onChange={(e) =>
									setKind(e.target.value === "cron" ? "cron" : "heartbeat")
								}
							>
								<option value="heartbeat">Interval</option>
								<option value="cron">Cron</option>
							</Select>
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
						<label className="ds-field" htmlFor={`${uid}-target`}>
							Send to
							<Select
								id={`${uid}-target`}
								wrapClassName="w-full"
								value={target}
								onChange={(e) => setTarget(e.target.value)}
								required
							>
								<option value="">Choose where to send it</option>
								{target && !targetKnown && (
									<option value={target}>{targetText(target, names)}</option>
								)}
								{targetGroups.map((g) => (
									<optgroup key={g.label} label={g.label}>
										{g.options.map((o) => (
											<option key={o.value} value={o.value}>
												{o.label}
											</option>
										))}
									</optgroup>
								))}
							</Select>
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
					<EmptyState text="No schedules yet." />
				) : (
					schedules.map((s) => {
						const active = s.status === "active";
						return (
							<div key={s.id} className="fd-card" data-schedule-id={s.id}>
								<div className="fd-card-head">
									<div>
										<div className="fd-title">{s.name}</div>
										<div className="fd-sub">
											{s.kind === "cron" ? (
												<>
													Cron <code>{s.expr}</code>
												</>
											) : (
												everyText(s.intervalSec ?? 0)
											)}{" "}
											· {targetText(s.target, names)}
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
									{s.nextRunAt ? ` · Next ${stamp(s.nextRunAt)}` : ""}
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
												active ? "pause the schedule" : "resume the schedule",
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
										className="ds-btn"
										onClick={() =>
											void actSchedule(
												{ action: "trigger", id: s.id },
												`/schedules/${encodeURIComponent(s.id)}/action`,
												"POST",
												`Started ${s.name}`,
												"run the schedule",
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
										onClick={() => void deleteSchedule(s)}
									>
										<Trash2Icon className="size-3.5" aria-hidden="true" />
										<span>Delete</span>
									</button>
								</div>
								{expandedSched === s.id && (
									<ScheduleRuns
										runs={runsBySched[s.id]}
										onRetry={() => toggleRunsOpen(s.id)}
									/>
								)}
							</div>
						);
					})
				)}
			</div>
		</>
	);
}

function ScheduleRuns({
	runs,
	onRetry,
}: {
	runs: ScheduleRunInfo[] | { error: unknown } | undefined;
	onRetry: () => unknown;
}) {
	if (!runs) return <div className="ds-muted">Loading runs…</div>;
	if (!Array.isArray(runs))
		return (
			<ErrorState
				inline
				what="load the runs"
				error={runs.error}
				onRetry={onRetry}
			/>
		);
	if (!runs.length) return <div className="ds-muted">No runs yet.</div>;
	return (
		<div className="ds-stack gap-2">
			{runs.map((r) => (
				<div key={r.id} className="fd-task">
					<div className="fd-card-head">
						<span className={pillTone(r.status)}>{runLabel(r.status)}</span>
						<span className="ds-muted">{sentence(ago(r.startedAt))}</span>
					</div>
					{r.detail && <div className="fd-sub">{r.detail}</div>}
				</div>
			))}
		</div>
	);
}
