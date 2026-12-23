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
	cacheRateLabel,
	compact,
	type Filters,
	filterRows,
	type Group,
	groupAmount,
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

const POLL_MS = 60_000;

const usageKey = (period: UsagePeriod) => ["usage", period] as const;

export function useUsage(period: UsagePeriod) {
	const covered = useCovered(usageKey(period));
	return useQuery(
		{
			queryKey: usageKey(period),
			queryFn: () => api.usage({ period, tz: localTz() }),
			refetchInterval: (q) =>
				q.state.data?.scanning
					? 3000
					: !covered || (q.state.data?.machines.length ?? 0) > 1
						? POLL_MS
						: false,
			placeholderData: keepPreviousData,
			retry: 1,
		},
		queryClient,
	);
}

export function invalidateUsage() {
	return queryClient.invalidateQueries({ queryKey: ["usage"] });
}

export function useAgentUsage(agentId: string, enabled = true) {
	const covered = useCovered(["agentUsage", agentId]) && !agentId.includes("/");
	return useQuery(
		{
			queryKey: ["agentUsage", agentId],
			queryFn: () => api.agentUsage(agentId),
			enabled,
			// ACP snapshots can change without a history event.
			refetchInterval: covered ? 60_000 : 30_000,
			staleTime: 15_000,
			retry: false,
		},
		queryClient,
	);
}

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
	// A harness with no price has no cost to draw: its flat line at $0 reads
	// as a second axis. The harness list shows it as "No price".
	const chart = useMemo(() => {
		const all = series(report, rows, metric);
		if (metric !== "cost") return all;
		const priced = new Set(harnesses.filter((h) => h.priced).map((h) => h.key));
		return { ...all, series: all.series.filter((s) => priced.has(s.key)) };
	}, [report, rows, metric, harnesses]);
	const fmt = metric === "cost" ? money : compact;
	const errors = report.machines.filter(
		(m) => m.error && (!filters.machine || filters.machine === m.id),
	);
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

export function harnessSubtitle(h: Group, metric: Metric): string {
	const rate = cacheRateLabel(h.tokens);
	const share =
		metric === "cost" && !h.priced
			? ""
			: percent(h.share) + (metric === "cost" ? " of cost" : " of tokens");
	return [
		share,
		metric === "cost" && `${compact(processed(h.tokens))} tokens`,
		rate !== "—" && `${rate} cached`,
	]
		.filter(Boolean)
		.join(" · ");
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
				amount: groupAmount(g, metric, fmt),
			}));
}
