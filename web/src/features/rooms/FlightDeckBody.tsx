import { RefreshCwIcon } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { errorText, request } from "../../api/client.ts";
import type {
	LaneDetail,
	LaneSummary,
	ScheduleInfo,
	WorkflowInfo,
	WorkflowRunInfo,
} from "../../api/types.ts";
import { navigate } from "../../lib/router.ts";
import { observer } from "../../lib/signals.ts";
import { flightDeckVersion, showToast } from "../../lib/store.ts";
import "./flightdeck.css";
import { LanesTab } from "./LanesTab.tsx";
import { SchedulesTab } from "./SchedulesTab.tsx";
import { WorkflowsTab } from "./WorkflowsTab.tsx";

export type Tab = "lanes" | "schedules" | "workflows";

export const FlightDeckBody = observer(function FlightDeckBody({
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
	const [workflows, setWorkflows] = useState<WorkflowInfo[]>([]);
	const [wfRuns, setWfRuns] = useState<WorkflowRunInfo[]>([]);
	const [loading, setLoading] = useState(true);
	const [busy, setBusy] = useState(false);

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
			showToast(errorText(e, "Failed to load Flight Deck data."), "warn");
		} finally {
			setLoading(false);
		}
	}, []);

	useEffect(() => {
		void rev;
		void loadAll();
	}, [rev, loadAll]);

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
				<LanesTab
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
					schedules={schedules}
					busy={busy}
					setBusy={setBusy}
					loadAll={loadAll}
				/>
			) : (
				<WorkflowsTab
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
