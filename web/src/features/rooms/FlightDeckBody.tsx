import { RefreshCwIcon } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { api, request } from "../../api/client.ts";
import type {
	AgentRow,
	LaneDetail,
	LaneSummary,
	RoomSummary,
	ScheduleInfo,
	WorkflowInfo,
	WorkflowRunInfo,
} from "../../api/types.ts";
import { observer } from "../../base/signals.ts";
import { apiErrorText, ErrorState } from "../../ds/index.ts";
import { ContentSkeleton } from "../../ds/ui/ContentSkeleton.tsx";
import type { PageProps } from "../../lib/registry.tsx";
import { navigate } from "../../lib/router.ts";
import { can, flightDeckVersion, showToast } from "../../lib/store.ts";
import "./flightdeck.css";
import { LanesTab } from "./LanesTab.tsx";
import { SchedulesTab } from "./SchedulesTab.tsx";
import { WorkflowsTab } from "./WorkflowsTab.tsx";

export type Tab = "lanes" | "schedules" | "workflows";

export function useFlightDeckAction(
	busy: boolean,
	setBusy: (b: boolean) => void,
	loadAll: () => Promise<void>,
) {
	return async <T,>(
		run: () => Promise<T>,
		okMsg: string | ((res: T) => string),
		// Completes "Couldn't …".
		what: string,
		// A full sentence for an error this action knows, or nothing.
		known?: (e: unknown) => string | undefined,
	): Promise<T | undefined> => {
		if (busy) return undefined;
		setBusy(true);
		try {
			const res = await run();
			showToast(typeof okMsg === "function" ? okMsg(res) : okMsg, "ok");
			await loadAll();
			return res;
		} catch (e) {
			if ((e as { name?: string })?.name !== "ProveCancelled")
				showToast(known?.(e) ?? apiErrorText(e, what), "warn");
			return undefined;
		} finally {
			setBusy(false);
		}
	};
}

export function parseFlightDeckTab(raw?: string): Tab | undefined {
	return raw === "schedules" || raw === "workflows" || raw === "lanes"
		? raw
		: undefined;
}

export const FlightDeckBody = observer(function FlightDeckBody({
	initialTab,
	mobile = false,
	group,
}: {
	initialTab?: Tab;
	mobile?: boolean;
	group?: string;
}) {
	const rev = flightDeckVersion.value;
	const [tab, setTab] = useState<Tab>(initialTab ?? "lanes");
	const tasks = tab === "lanes";
	const title = tasks ? "Tasks" : "Automations";
	const [lanes, setLanes] = useState<LaneSummary[]>([]);
	const [activeSlug, setActiveSlug] = useState<string | null>(null);
	const activeSlugRef = useRef<string | null>(null);
	activeSlugRef.current = activeSlug;
	const [detail, setDetail] = useState<LaneDetail | null>(null);
	const [schedules, setSchedules] = useState<ScheduleInfo[]>([]);
	const [workflows, setWorkflows] = useState<WorkflowInfo[]>([]);
	const [wfRuns, setWfRuns] = useState<WorkflowRunInfo[]>([]);
	const [loading, setLoading] = useState(true);
	const [repeat, setRepeat] = useState<string>();
	const [busy, setBusy] = useState(false);
	const [failed, setFailed] = useState<unknown>(null);
	const [loaded, setLoaded] = useState(false);
	const [groups, setGroups] = useState<RoomSummary[]>([]);
	const generation = useRef(0);

	const [agents, setAgents] = useState<AgentRow[]>([]);
	const [taskLists, setTaskLists] = useState<LaneSummary[]>([]);

	// Names for headings and pickers, so that no address shows. A failure
	// here leaves a picker shorter; the page still works.
	useEffect(() => {
		let alive = true;
		const load = <T,>(run: Promise<{ items: T[] }>, set: (v: T[]) => void) =>
			run.then((res) => alive && set(res.items)).catch(() => {});
		if (can("rooms")) void load(api.rooms(false), setGroups);
		if (!tasks) {
			void load(api.agents({ limit: 80 }), setAgents);
			void load(request<{ items: LaneSummary[] }>("/lanes"), setTaskLists);
		}
		return () => {
			alive = false;
		};
	}, [tasks]);
	const groupTitle = groups.find((g) => g.slug === group)?.title;

	const loadAll = useCallback(async () => {
		const requestId = ++generation.current;
		try {
			if (!tasks) {
				const [sRes, wRes, wrRes] = await Promise.all([
					request<{ items: ScheduleInfo[] }>("/schedules"),
					request<{ items: WorkflowInfo[] }>("/workflows"),
					request<{ items: WorkflowRunInfo[] }>("/workflows/runs"),
				]);
				if (requestId !== generation.current) return;
				setFailed(null);
				setSchedules(sRes.items);
				setWorkflows(wRes.items);
				setWfRuns(wrRes.items);
				setLoaded(true);
				return;
			}
			const { items } = await request<{ items: LaneSummary[] }>("/lanes");
			if (requestId !== generation.current) return;
			setFailed(null);
			const lists = group ? items.filter((l) => l.roomSlug === group) : items;
			setLanes(lists);
			const cur = activeSlugRef.current;
			const nextSlug =
				cur && lists.some((x) => x.slug === cur)
					? cur
					: (lists[0]?.slug ?? null);
			activeSlugRef.current = nextSlug;
			setActiveSlug(nextSlug);
			if (nextSlug) {
				const d = await request<LaneDetail>(
					`/lanes/${encodeURIComponent(nextSlug)}`,
				);
				if (
					requestId === generation.current &&
					activeSlugRef.current === nextSlug
				)
					setDetail(d);
			} else {
				setDetail(null);
			}
			setLoaded(true);
		} catch (e) {
			if (requestId === generation.current) {
				setFailed(e ?? true);
			}
		} finally {
			if (requestId === generation.current) setLoading(false);
		}
	}, [group, tasks]);

	useEffect(() => {
		void rev;
		void loadAll();
	}, [rev, loadAll]);

	return (
		<div
			className={
				mobile
					? "fd-phone-body p-3 ds-stack gap-3 min-w-0"
					: "fd-body flex-1 min-h-0 min-w-0 overflow-y-auto overflow-x-hidden p-4 ds-stack gap-3"
			}
		>
			<div className="flex items-center justify-between gap-2 flex-wrap min-w-0">
				{tasks ? (
					<strong className="min-w-0 [overflow-wrap:anywhere]">
						{group
							? groupTitle
								? `Tasks for ${groupTitle}`
								: "Tasks for this group"
							: "Task lists"}
					</strong>
				) : (
					<div
						className="fd-tabs flex items-center gap-1 flex-wrap"
						role="tablist"
						aria-label="Automation sections"
					>
						{(
							[
								["schedules", "Schedules", schedules.length],
								["workflows", "Workflows", workflows.length],
							] as const
						).map(([key, label, count]) => (
							<button
								key={key}
								type="button"
								role="tab"
								aria-selected={tab === key}
								className={`fd-tab${tab === key ? " is-active" : ""}`}
								onClick={() => {
									setRepeat(undefined);
									setTab(key);
								}}
							>
								{label} <span>{count}</span>
							</button>
						))}
					</div>
				)}
				<div className="fd-actions">
					{group && (
						<button
							type="button"
							className="ds-btn"
							onClick={() =>
								navigate({ view: "page", name: "rooms", arg: group })
							}
						>
							Open group
						</button>
					)}
					<button
						type="button"
						className="ds-btn"
						aria-label={`Refresh ${title}`}
						title="Refresh"
						onClick={() => void loadAll()}
					>
						<RefreshCwIcon className="size-3.5" aria-hidden="true" />
						<span>Refresh</span>
					</button>
				</div>
			</div>

			{!!failed && !loading && (
				<ErrorState
					inline={loaded}
					what={`load ${title.toLowerCase()}`}
					error={failed}
					onRetry={loadAll}
				/>
			)}
			{/* A failed refresh keeps the page and any open form. */}
			{loading ? (
				<ContentSkeleton label={`Loading ${title}`} rowClass="fd-card" />
			) : !loaded ? null : tab === "lanes" ? (
				<LanesTab
					group={group}
					groups={groups}
					lanes={lanes}
					activeSlug={activeSlug}
					detail={detail}
					busy={busy}
					setBusy={setBusy}
					setDetail={setDetail}
					setActiveSlug={setActiveSlug}
					activeSlugRef={activeSlugRef}
					loadAll={loadAll}
				/>
			) : tab === "schedules" ? (
				<SchedulesTab
					workflow={repeat}
					schedules={schedules}
					workflows={workflows}
					groups={groups}
					agents={agents}
					taskLists={taskLists}
					busy={busy}
					setBusy={setBusy}
					loadAll={loadAll}
				/>
			) : (
				<WorkflowsTab
					onRepeat={(name) => {
						setRepeat(name);
						setTab("schedules");
					}}
					workflows={workflows}
					wfRuns={wfRuns}
					busy={busy}
					setBusy={setBusy}
					loadAll={loadAll}
				/>
			)}
		</div>
	);
});

export const FlightDeckDesktop = observer(function FlightDeckDesktop({
	params,
}: PageProps) {
	const title =
		params?.tab === "schedules" || params?.tab === "workflows"
			? "Automations"
			: "Tasks";
	return (
		<main className="ds-page fd-page overflow-hidden" aria-label={title}>
			<header className="flex-none ds-stack gap-2 min-w-0 px-4 py-3 border-b border-[var(--ds-border)] bg-[var(--ds-surface)]">
				<div className="fd-head-top flex items-center justify-between gap-2 flex-wrap">
					<h1 className="m-0 text-[length:var(--ds-text-title2)] leading-[1.25] font-semibold tracking-[var(--ds-tracking-title)]">
						{title}
					</h1>
				</div>
			</header>
			<FlightDeckBody
				key={JSON.stringify(params)}
				group={params?.group}
				initialTab={parseFlightDeckTab(params?.tab)}
			/>
		</main>
	);
});
