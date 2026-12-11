import {
	billableTokens,
	cacheWrites,
	isLocalModel,
	priceFor,
	processed,
	tokenCosts,
} from "../../../src/usage/prices.ts";
import type {
	UsageCostSource,
	UsagePeriod,
	UsagePrice,
	UsageReport,
	UsageRow,
	UsageTokenSource,
	UsageTokens,
} from "../api/types.ts";
import { readJsonStorage, writeJsonStorage } from "../lib/storage.ts";

export {
	ACP_UNATTRIBUTED_MODEL,
	cacheWrites,
	isLocalModel,
	modelName,
	normalizeModel,
	processed,
} from "../../../src/usage/prices.ts";

export const LOCAL_LABEL = "Local · $0";
export type Metric = "cost" | "tokens";
export interface Filters {
	machine: string | null;
	harness: string | null;
}

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const PREFS_KEY = "pulsar.usage";

const TOKEN_SOURCE_LABELS: Record<UsageTokenSource, string> = {
	reported: "reported tokens",
	local: "local tokens",
	unavailable: "tokens unavailable",
};
const COST_SOURCE_LABELS: Record<UsageCostSource, string> = {
	reported: "Agent-reported cost",
	estimated: "API estimate",
	local: "Local inference",
	unavailable: "Cost unavailable",
};

export const tokenSourcesLabel = (sources: readonly UsageTokenSource[]) =>
	sources.map((s) => TOKEN_SOURCE_LABELS[s]).join(" · ");
export const costSourcesLabel = (sources: readonly UsageCostSource[]) =>
	sources.map((s) => COST_SOURCE_LABELS[s]).join(" · ");

export function usageSourceLabel(metric: Metric, rows: UsageRow[]) {
	if (metric === "tokens")
		return tokenSourcesLabel([
			...new Set(
				rows.map(
					(r) =>
						r.tokenSource ?? (isLocalModel(r.model) ? "local" : "reported"),
				),
			),
		]);
	return costSourcesLabel([
		...new Set(
			rows.map(
				(r) =>
					r.costSource ??
					(isLocalModel(r.model)
						? "local"
						: r.cost === null
							? "unavailable"
							: "estimated"),
			),
		),
	]);
}

export const ZERO: UsageTokens = {
	input: 0,
	cacheRead: 0,
	cacheWrite5m: 0,
	cacheWrite1h: 0,
	output: 0,
	records: 0,
};

export function addTokens(a: UsageTokens, b: UsageTokens): UsageTokens {
	const writes =
		(a.cacheWriteUnspecified ?? 0) + (b.cacheWriteUnspecified ?? 0);
	const unspecified = (a.inputUnspecified ?? 0) + (b.inputUnspecified ?? 0);
	return {
		...(writes > 0 && { cacheWriteUnspecified: writes }),
		...(unspecified > 0 && { inputUnspecified: unspecified }),
		input: a.input + b.input,
		cacheRead: a.cacheRead + b.cacheRead,
		cacheWrite5m: a.cacheWrite5m + b.cacheWrite5m,
		cacheWrite1h: a.cacheWrite1h + b.cacheWrite1h,
		output: a.output + b.output,
		records: a.records + b.records,
	};
}

export const filterRows = (rows: UsageRow[], f: Filters) =>
	rows.filter(
		(r) =>
			(!f.machine || r.machine === f.machine) &&
			(!f.harness || r.harness === f.harness),
	);

export interface Totals {
	tokens: UsageTokens;
	cost: number;
	unpricedRecords: number;
	unpricedModels: string[];
	sessions: number;
}

export function totals(
	report: UsageReport,
	rows: UsageRow[],
	f: Filters,
): Totals {
	let tokens = ZERO,
		cost = 0,
		unpricedRecords = 0;
	const unpriced = new Set<string>();
	for (const r of rows) {
		tokens = addTokens(tokens, r);
		if (r.cost === null) {
			unpricedRecords += r.records;
			unpriced.add(r.model);
		} else cost += r.cost;
	}
	const sessions = report.sessions
		.filter(
			(s) =>
				(!f.machine || s.machine === f.machine) &&
				(!f.harness || s.harness === f.harness),
		)
		.reduce((n, s) => n + s.count, 0);
	return {
		tokens,
		cost,
		unpricedRecords,
		unpricedModels: [...unpriced].sort(),
		sessions,
	};
}

export const value = (m: Metric, cost: number, t: UsageTokens) =>
	m === "cost" ? cost : processed(t);

export interface Group {
	key: string;
	tokens: UsageTokens;
	cost: number;
	share: number;
}

function groupBy(
	rows: UsageRow[],
	key: (r: UsageRow) => string,
	metric: Metric,
): Group[] {
	const m = new Map<string, { tokens: UsageTokens; cost: number }>();
	for (const r of rows) {
		const k = key(r);
		const g = m.get(k) ?? { tokens: ZERO, cost: 0 };
		m.set(k, { tokens: addTokens(g.tokens, r), cost: g.cost + (r.cost ?? 0) });
	}
	const all = [...m.values()].reduce(
		(n, g) => n + value(metric, g.cost, g.tokens),
		0,
	);
	return [...m]
		.map(([k, g]) => ({
			key: k,
			...g,
			share: all > 0 ? value(metric, g.cost, g.tokens) / all : 0,
		}))
		.sort(
			(a, b) =>
				value(metric, b.cost, b.tokens) - value(metric, a.cost, a.tokens) ||
				a.key.localeCompare(b.key),
		);
}

export const byHarness = (rows: UsageRow[], metric: Metric) =>
	groupBy(rows, (r) => r.harness, metric);
export const byModel = (rows: UsageRow[], metric: Metric) =>
	groupBy(rows, (r) => r.model, metric);
export const byBucket = (rows: UsageRow[], metric: Metric) =>
	groupBy(rows, (r) => String(r.t), metric).sort(
		(a, b) => Number(b.key) - Number(a.key),
	);

export function buckets(report: UsageReport): number[] {
	const step = report.bucket === "hour" ? HOUR : DAY;
	const out: number[] = [];
	for (let t = report.from; t <= report.to && out.length < 400; t += step)
		out.push(t);
	return out;
}

export interface Series {
	key: string;
	points: number[];
}

export function series(
	report: UsageReport,
	rows: UsageRow[],
	metric: Metric,
	key: (r: UsageRow) => string = (r) => r.harness,
): { buckets: number[]; series: Series[] } {
	const bs = buckets(report);
	const index = new Map(bs.map((t, i) => [t, i]));
	const m = new Map<string, number[]>();
	for (const r of rows) {
		const i = index.get(r.t);
		if (i === undefined) continue;
		const k = key(r);
		let pts = m.get(k);
		if (!pts) {
			pts = bs.map(() => 0);
			m.set(k, pts);
		}
		pts[i]! += metric === "cost" ? (r.cost ?? 0) : processed(r);
	}
	const list = [...m].map(([k, points]) => ({ key: k, points }));
	list.sort(
		(a, b) =>
			b.points.reduce((x, y) => x + y, 0) - a.points.reduce((x, y) => x + y, 0),
	);
	return { buckets: bs, series: list };
}

const priceTableOf = (prices: UsagePrice[]) =>
	new Map(prices.map((p) => [p.model, p]));
export const priceOf = (
	model: string,
	prices: UsagePrice[],
	harness?: string,
) => priceFor(model, priceTableOf(prices), harness) as UsagePrice | null;

function forEachPriced(
	rows: UsageRow[],
	prices: UsagePrice[],
	fn: (
		counts: ReturnType<typeof billableTokens>,
		p: NonNullable<ReturnType<typeof priceFor>>,
	) => void,
) {
	const table = priceTableOf(prices);
	const haikuDefault =
		table.get("claude-haiku-5-5")?.source === "default"
			? table.get("claude-haiku-5-5")
			: undefined;
	for (const r of rows) {
		if (r.cost === null) continue;
		const p = priceFor(r.model, table, r.harness);
		if (p)
			fn(
				billableTokens(
					r,
					r.harness,
					r.model,
					!!haikuDefault && p === haikuDefault,
				),
				p,
			);
	}
}

export function costByType(rows: UsageRow[], prices: UsagePrice[]) {
	const out = { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 };
	forEachPriced(rows, prices, (counts, p) => {
		const costs = tokenCosts(counts, p);
		out.input += costs.input;
		out.cacheRead += costs.cacheRead;
		out.cacheWrite += costs.cacheWrite;
		out.output += costs.output;
	});
	return out;
}

export function cacheSavings(rows: UsageRow[], prices: UsagePrice[]) {
	let saved = 0;
	forEachPriced(rows, prices, (counts, p) => {
		saved += (counts.cacheRead * (p.input - p.cacheRead)) / 1e6;
	});
	return Math.max(0, saved);
}

export function cacheHitRate(t: UsageTokens) {
	const input = t.input + t.cacheRead + cacheWrites(t);
	return input > 0 ? t.cacheRead / input : 0;
}

export function money(n: number): string {
	if (n === 0) return "$0";
	if (n < 0.01) return "<$0.01";
	return n < 1000
		? `$${n.toFixed(2)}`
		: `$${Math.round(n).toLocaleString("en-US")}`;
}

export function compact(n: number): string {
	if (n < 1000) return String(Math.round(n));
	for (const [d, u] of [
		[1e12, "T"],
		[1e9, "B"],
		[1e6, "M"],
		[1e3, "K"],
	] as const) {
		if (n >= d) {
			const v = n / d;
			return `${v >= 100 ? Math.round(v) : v.toFixed(1).replace(/\.0$/, "")}${u}`;
		}
	}
	return String(n);
}

export const percent = (x: number) =>
	`${x > 0 && x < 0.01 ? "<1" : Math.round(x * 100)}%`;
export const bucketLabel = (t: number, bucket: "hour" | "day") =>
	bucket === "hour"
		? new Date(t).toLocaleTimeString(undefined, { hour: "numeric" })
		: new Date(t).toLocaleDateString(undefined, {
				month: "short",
				day: "numeric",
			});
export const localTz = () => -new Date().getTimezoneOffset();

export const PERIODS: { value: UsagePeriod; label: string }[] = [
	{ value: "24h", label: "24h" },
	{ value: "7d", label: "7d" },
	{ value: "30d", label: "30d" },
	{ value: "90d", label: "90d" },
];
export const METRICS: { value: Metric; label: string; key: string }[] = [
	{ value: "cost", label: "Cost", key: "C" },
	{ value: "tokens", label: "Tokens", key: "T" },
];

export interface Prefs {
	period: UsagePeriod;
	metric: Metric;
	breakdown: "model" | "day";
}
export const savePrefs = (p: Prefs) => writeJsonStorage(PREFS_KEY, p);
export function loadPrefs(): Prefs {
	const d: Prefs = { period: "7d", metric: "cost", breakdown: "model" };
	const v = readJsonStorage<Partial<Prefs>>(PREFS_KEY, {});
	return {
		period: PERIODS.some((p) => p.value === v.period)
			? (v.period as UsagePeriod)
			: d.period,
		metric: v.metric === "tokens" ? "tokens" : d.metric,
		breakdown: v.breakdown === "day" ? "day" : d.breakdown,
	};
}

export const harnessesOf = (report: UsageReport | undefined) =>
	report ? [...new Set(report.rows.map((r) => r.harness))].sort() : [];

export const usageTotalsList = (
	report: UsageReport,
	rows: UsageRow[],
	t: UsageTokens,
): [string, string][] => [
	["Processed tokens", compact(processed(t))],
	["Cached input", compact(t.cacheRead)],
	["Uncached input", compact(t.input)],
	["Output", compact(t.output)],
	["Cache savings", money(cacheSavings(rows, report.prices))],
];

export function modelBreakdownAmount(
	g: { key: string; cost: number; tokens: UsageTokens },
	rows: UsageRow[],
	metric: Metric,
	fmt: (n: number) => string,
): string {
	if (metric === "cost" && isLocalModel(g.key)) return LOCAL_LABEL;
	if (
		metric === "cost" &&
		rows.some((r) => r.model === g.key && r.cost === null)
	)
		return "No price";
	return fmt(value(metric, g.cost, g.tokens));
}
