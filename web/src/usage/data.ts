/** Reads for the usage page and the session header's usage line. */
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import { api } from "../api/client.ts";
import type { UsagePeriod, UsageReport } from "../api/types.ts";
import { queryClient, useCovered } from "../data/hooks.ts";
import {
	bucketLabel,
	byBucket,
	byHarness,
	byModel,
	compact,
	type Filters,
	filterRows,
	loadPrefs,
	localTz,
	type Metric,
	modelBreakdownAmount,
	modelName,
	money,
	type Prefs,
	percent,
	processed,
	savePrefs,
	series,
	totals,
	usageTotalsList,
	value,
} from "./model.ts";

/**
 * Fallback re-read (ms): `usage` notices keep this machine's numbers live
 * (data/live.ts); this covers a reconnecting stream and other machines'
 * session lines, which send no notice here.
 */
const POLL_MS = 60_000;

const usageKey = (period: UsagePeriod) => ["usage", period] as const;

/**
 * The report for a period, live: re-read on each `usage` and `limit`
 * notice. The previous period's report stays on screen while the next loads.
 */
export function useUsage(period: UsagePeriod) {
	const covered = useCovered(usageKey(period));
	return useQuery(
		{
			queryKey: usageKey(period),
			queryFn: () => api.usage({ period, tz: localTz() }),
			// Other machines' tokens come only from asking: poll while it shows any.
			refetchInterval: (q) =>
				!covered || (q.state.data?.machines.length ?? 0) > 1 ? POLL_MS : false,
			placeholderData: keepPreviousData,
			retry: 1,
		},
		queryClient,
	);
}

/** Every period's report re-prices after a price edit. */
export function invalidateUsage() {
	return queryClient.invalidateQueries({ queryKey: ["usage"] });
}

/**
 * One agent's usage, for the session header (quiet on errors): live from
 * `usage` notices for this machine's agents, a slow poll for another
 * machine's (a pool address) or while the stream is down.
 */
export function useAgentUsage(agentId: string, enabled = true) {
	const covered = useCovered(["agentUsage", agentId]) && !agentId.includes("/");
	return useQuery(
		{
			queryKey: ["agentUsage", agentId],
			queryFn: () => api.agentUsage(agentId),
			enabled,
			refetchInterval: covered ? false : 30_000,
			staleTime: 15_000,
			retry: false,
		},
		queryClient,
	);
}

/** Shared state for UsageView (desktop) and UsagePhone (mobile). */
export function useUsagePage() {
	const [prefs, setPrefs] = useState(loadPrefs);
	const [filters, setFilters] = useState<Filters>({
		machine: null,
		harness: null,
	});
	const [model, setModel] = useState<string | null>(null);
	const [prices, setPrices] = useState(false);
	const q = useUsage(prefs.period);
	const update = (p: Partial<Prefs>) =>
		setPrefs((old) => {
			const next = { ...old, ...p };
			savePrefs(next);
			return next;
		});
	return {
		prefs,
		update,
		filters,
		setFilters,
		model,
		setModel,
		prices,
		setPrices,
		q,
	};
}

/** Derived report metrics shared by UsageView and UsagePhone. */
export function useUsageMetrics(
	report: UsageReport,
	metric: Metric,
	filters: Filters,
) {
	const rows = useMemo(
		() => filterRows(report.rows, filters),
		[report, filters],
	);
	const t = useMemo(
		() => totals(report, rows, filters),
		[report, rows, filters],
	);
	const harnesses = useMemo(() => byHarness(rows, metric), [rows, metric]);
	const chart = useMemo(
		() => series(report, rows, metric),
		[report, rows, metric],
	);
	const fmt = metric === "cost" ? money : compact;
	const errors = report.machines.filter((m) => m.error);
	const whole = value(metric, t.cost, t.tokens);
	const chartLabel = `${report.bucket === "hour" ? "Hourly" : "Daily"} ${metric === "cost" ? "cost" : "tokens"}`;
	const summaryFigure =
		metric === "cost" && rows.every((row) => row.cost === null)
			? "—"
			: fmt(whole);
	const totalItems = usageTotalsList(report, rows, t.tokens);
	return {
		rows,
		t,
		harnesses,
		chart,
		fmt,
		errors,
		chartLabel,
		summaryFigure,
		totalItems,
	};
}

export function harnessSubtitle(
	h: { share: number; tokens: Parameters<typeof processed>[0] },
	metric: Metric,
): string {
	return `${percent(h.share)} of ${metric === "cost" ? "cost" : "tokens"}${metric === "cost" ? ` · ${compact(processed(h.tokens))} tokens` : ""}`;
}

export function breakdownItems(
	rows: UsageReport["rows"],
	metric: Metric,
	bucket: UsageReport["bucket"],
	breakdown: "model" | "day",
	fmt: (n: number) => string,
) {
	return breakdown === "model"
		? byModel(rows, metric).map((g) => ({
				key: g.key,
				label: modelName(g.key),
				share: g.share,
				amount: modelBreakdownAmount(g, rows, metric, fmt),
			}))
		: byBucket(rows, metric).map((g) => ({
				key: String(g.key),
				label: bucketLabel(Number(g.key), bucket),
				share: g.share,
				amount: fmt(value(metric, g.cost, g.tokens)),
			}));
}
