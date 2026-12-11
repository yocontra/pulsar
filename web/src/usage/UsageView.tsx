/**
 * The desktop usage page body (the phone has its own, UsagePhone.tsx):
 * filters (machine, harness), period and Cost/Tokens toggles, the total
 * with its per-harness rows, the chart, totals, cost by type and the
 * Model/Day breakdown. Numbers come from one `GET /usage` report.
 */
import { InfoIcon } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import type { UsagePeriod, UsageReport, UsageRow } from "../api/types.ts";
import { AgentAvatar, harnessName, plural } from "../ds/index.ts";
import Limits from "../features/limits/Limits.tsx";
import {
	breakdownItems,
	harnessSubtitle,
	useUsageMetrics,
	useUsagePage,
} from "./data.ts";
import { ModelSheet, PricesSheet, type SheetFrame } from "./ModelSheet.tsx";
import {
	bucketLabel,
	compact,
	costByType,
	type Filters,
	filterRows,
	harnessesOf,
	METRICS,
	type Metric,
	money,
	PERIODS,
	percent,
	usageSourceLabel,
	value,
} from "./model.ts";
import { seriesColor, UsageChart } from "./UsageChart.tsx";
import "./usage.css";

const USAGE_BODY =
	"flex flex-col gap-6 px-4 pt-5 pb-8 overflow-y-auto min-h-0 transition-opacity duration-[var(--ds-dur)] ease-out";
const USAGE_DIM = " opacity-40 delay-150";

function Segmented<T extends string>({
	label,
	value,
	options,
	onChange,
}: {
	label: string;
	value: T;
	options: { value: T; label: string; title?: string }[];
	onChange: (v: T) => void;
}) {
	return (
		<div
			className="usage-seg inline-flex rounded-[var(--ds-radius-sm)] border border-[var(--ds-border-subtle)] bg-[var(--ds-control)] p-[2px]"
			role="radiogroup"
			aria-label={label}
		>
			{options.map((o) => (
				<button
					key={o.value}
					type="button"
					role="radio"
					aria-checked={value === o.value}
					title={o.title}
					className={`ds-focus-ring min-h-[calc(var(--ds-hit)-4px)] rounded-[calc(var(--ds-radius-sm)-2px)] border-0 px-2 text-[length:var(--ds-text-secondary)] cursor-pointer ${value === o.value ? "on bg-[var(--ds-surface)] text-[var(--ds-text)] shadow-[var(--ds-shadow-xs)]" : "bg-transparent text-[var(--ds-text-2)]"}`}
					onClick={() => onChange(o.value)}
				>
					{o.label}
				</button>
			))}
		</div>
	);
}

const isTyping = (t: EventTarget | null) =>
	t instanceof HTMLElement &&
	(t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName));

const selectCls =
	"usage-select ds-focus-ring ds-ellipsis min-w-0 max-w-[14em] h-[var(--ds-hit)] px-2 border-0 rounded-[var(--ds-radius-sm)] bg-transparent text-[var(--ds-text)] font-inherit text-[length:var(--ds-text-body)] cursor-pointer hover:bg-[var(--ds-surface-hover)]";

export function UsageLoadError({ onRetry }: { onRetry: () => void }) {
	return (
		<p
			className="mx-4 mt-3 mb-0 text-[length:var(--ds-text-secondary)] text-[var(--ds-danger-text)]"
			role="alert"
		>
			Couldn't load usage.{" "}
			<button
				type="button"
				className="p-0 border-0 bg-transparent text-[var(--ds-link)] font-inherit cursor-pointer"
				onClick={onRetry}
			>
				Try again
			</button>
		</p>
	);
}

export function UsageModals({
	page,
	frame,
}: {
	page: ReturnType<typeof useUsagePage>;
	frame?: SheetFrame;
}) {
	const report = page.q.data;
	if (!report) return null;
	return (
		<>
			{page.model && (
				<ModelSheet
					report={report}
					rows={filterRows(report.rows, page.filters)}
					model={page.model}
					metric={page.prefs.metric}
					onClose={() => page.setModel(null)}
					frame={frame}
				/>
			)}
			{page.prices && (
				<PricesSheet
					report={report}
					onClose={() => page.setPrices(false)}
					frame={frame}
				/>
			)}
		</>
	);
}

export function UsageView() {
	const page = useUsagePage();
	const { prefs, update, filters, setFilters, model, prices, setPrices, q } =
		page;

	// Keys: C / T switch the metric, mod+shift+1..4 the period.
	useEffect(() => {
		const onKey = (e: KeyboardEvent) => {
			if (isTyping(e.target) || model || prices) return;
			const mod = e.metaKey || e.ctrlKey;
			if (mod && e.shiftKey && /^Digit[1-4]$/.test(e.code)) {
				e.preventDefault();
				update({ period: PERIODS[Number(e.code.slice(5)) - 1]!.value });
				return;
			}
			if (mod || e.altKey || e.shiftKey) return;
			if (e.key === "c" || e.key === "C") update({ metric: "cost" });
			if (e.key === "t" || e.key === "T") update({ metric: "tokens" });
		};
		window.addEventListener("keydown", onKey);
		return () => window.removeEventListener("keydown", onKey);
	}, [model, prices]);

	const report = q.data;
	const mod = /Mac|iP/.test(navigator.platform) ? "⌘" : "Ctrl+";
	return (
		<div className="usage usage-desktop relative flex min-h-0 flex-1 flex-col text-[var(--ds-text)] [container:usage/inline-size]">
			<header className="ds-page-head">
				<nav
					className="flex min-w-0 flex-1 items-center gap-1"
					aria-label="Usage filters"
				>
					<h1 className="usage-title m-0 text-[length:var(--ds-text-headline)] font-semibold">
						Usage
					</h1>
					<span
						className="usage-sep text-[var(--ds-text-4)]"
						aria-hidden="true"
					>
						›
					</span>
					<select
						className={selectCls}
						aria-label="Machine"
						value={filters.machine ?? ""}
						onChange={(e) => {
							if (e.target.value === "\0prices") {
								setPrices(true);
								return;
							}
							setFilters((f) => ({ ...f, machine: e.target.value || null }));
						}}
					>
						<option value="">All machines</option>
						{report?.machines.map((m) => (
							<option key={m.id} value={m.id}>
								{m.name}
							</option>
						))}
						<option value={"\0prices"}>Model prices…</option>
					</select>
					<span
						className="usage-sep text-[var(--ds-text-4)]"
						aria-hidden="true"
					>
						›
					</span>
					<select
						className={selectCls}
						aria-label="Harness"
						value={filters.harness ?? ""}
						onChange={(e) =>
							setFilters((f) => ({ ...f, harness: e.target.value || null }))
						}
					>
						<option value="">All harnesses</option>
						{harnessesOf(report).map((h) => (
							<option key={h} value={h}>
								{harnessName(h)}
							</option>
						))}
					</select>
				</nav>
				<div className="usage-controls flex flex-none items-center gap-2">
					<Segmented
						label="Period"
						value={prefs.period}
						options={PERIODS.map((p, i) => ({
							...p,
							title: `${p.label} (${mod}Shift+${i + 1})`,
						}))}
						onChange={(period) => update({ period })}
					/>
					<select
						className={`${selectCls} usage-compact hidden`}
						aria-label="Period"
						value={prefs.period}
						onChange={(e) => update({ period: e.target.value as UsagePeriod })}
					>
						{PERIODS.map((p) => (
							<option key={p.value} value={p.value}>
								{p.label}
							</option>
						))}
					</select>
					<Segmented
						label="Show"
						value={prefs.metric}
						options={METRICS.map((m) => ({
							...m,
							title: `${m.label} (${m.key})`,
						}))}
						onChange={(metric) => update({ metric })}
					/>
				</div>
			</header>
			{!report && q.isError && (
				<UsageLoadError onRetry={() => void q.refetch()} />
			)}
			{!report && !q.isError && <UsageSkeleton />}
			{report && (
				<Body
					report={report}
					metric={prefs.metric}
					filters={filters}
					breakdown={prefs.breakdown}
					onBreakdown={(breakdown) => update({ breakdown })}
					onModel={page.setModel}
					dim={q.isPlaceholderData}
				/>
			)}
			<UsageModals page={page} />
		</div>
	);
}

function Body({
	report,
	metric,
	filters,
	breakdown,
	onBreakdown,
	onModel,
	dim,
}: {
	report: UsageReport;
	metric: Metric;
	filters: Filters;
	breakdown: "model" | "day";
	onBreakdown: (b: "model" | "day") => void;
	onModel: (model: string) => void;
	dim: boolean;
}) {
	const {
		rows,
		t,
		harnesses,
		chart,
		fmt,
		errors,
		chartLabel,
		summaryFigure,
		totalItems,
	} = useUsageMetrics(report, metric, filters);
	if (rows.length === 0)
		return (
			<div className={`${USAGE_BODY}${dim ? USAGE_DIM : ""}`}>
				<MachineErrors errors={errors} />
				<Limits report={report} />
				<p className="my-10 text-center text-[var(--ds-text-3)]" role="status">
					{report.scanning && !report.scannedAt
						? "Reading session files…"
						: "No usage yet."}
				</p>
			</div>
		);
	return (
		<div className={`${USAGE_BODY}${dim ? USAGE_DIM : ""}`}>
			<MachineErrors errors={errors} />
			<Limits report={report} />
			<section className="usage-top">
				<div className="usage-summary">
					<p
						className="usage-figure ds-num m-0 text-[36px] leading-[40px] font-semibold tracking-[-0.02em]"
						data-testid="usage-total"
					>
						{summaryFigure}
					</p>
					<p className="usage-sub relative mt-1 mb-4 flex items-center gap-1 text-[length:var(--ds-text-secondary)] text-[var(--ds-text-3)]">
						{plural(t.sessions, "session")} · {usageSourceLabel(metric, rows)}
						{metric === "cost" && t.unpricedRecords > 0 && (
							<Unpriced records={t.unpricedRecords} models={t.unpricedModels} />
						)}
					</p>
					<ul
						className="usage-harnesses m-0 list-none p-0"
						aria-label="By harness"
					>
						{harnesses.map((h) => (
							<li
								key={h.key}
								className="usage-harness grid grid-cols-[auto_auto_minmax(0,1fr)_auto] items-center gap-x-2 border-t border-[var(--ds-hairline)] py-2"
							>
								<span
									className="usage-dot h-2 w-2 flex-none rounded-full"
									style={{ background: seriesColor(h.key) }}
									aria-hidden="true"
								/>
								<AgentAvatar harness={h.key} size="xs" />
								<span className="ds-ellipsis">{harnessName(h.key)}</span>
								<span className="ds-num">
									{fmt(value(metric, h.cost, h.tokens))}
								</span>
								<span className="col-[3/-1] text-[length:var(--ds-text-caption)] text-[var(--ds-text-3)]">
									{harnessSubtitle(h, metric)}
								</span>
							</li>
						))}
					</ul>
				</div>
				<div className="usage-chart-wrap">
					<h2 className="ds-label-cap m-0 mb-2">{chartLabel}</h2>
					<UsageChart
						buckets={chart.buckets}
						series={chart.series}
						label={chartLabel}
						format={fmt}
						bucketLabel={(b) => bucketLabel(b, report.bucket)}
						name={harnessName}
					/>
				</div>
			</section>
			<Totals items={totalItems} />
			<TypeShares report={report} rows={rows} metric={metric} />
			<section className="usage-breakdown" aria-labelledby="usage-bd">
				<div className="mb-2 flex items-center justify-between">
					<h2 className="ds-label-cap m-0" id="usage-bd">
						Breakdown
					</h2>
					<Segmented
						label="Breakdown by"
						value={breakdown}
						options={[
							{ value: "model", label: "Model" },
							{
								value: "day",
								label: report.bucket === "hour" ? "Hour" : "Day",
							},
						]}
						onChange={onBreakdown}
					/>
				</div>
				<ul className="m-0 list-none p-0">
					{breakdownItems(rows, metric, report.bucket, breakdown, fmt).map(
						(item) => (
							<li
								key={item.key}
								className={
									breakdown === "day"
										? "usage-row cursor-default hover:bg-transparent"
										: undefined
								}
							>
								{breakdown === "model" ? (
									<button
										type="button"
										className="usage-row ds-focus-ring"
										onClick={() => onModel(item.key)}
									>
										<span className="usage-row-name ds-ellipsis">
											{item.label}
										</span>
										<ShareBar share={item.share} />
										<span className="ds-num">{item.amount}</span>
									</button>
								) : (
									<>
										<span className="usage-row-name ds-ellipsis">
											{item.label}
										</span>
										<ShareBar share={item.share} />
										<span className="ds-num">{item.amount}</span>
									</>
								)}
							</li>
						),
					)}
				</ul>
			</section>
		</div>
	);
}

export function MachineErrors({ errors }: { errors: UsageReport["machines"] }) {
	if (!errors.length) return null;
	return (
		<ul
			className="m-0 list-none rounded-[var(--ds-radius-sm)] bg-[var(--ds-needs-soft,var(--ds-surface-2))] px-3 py-2 text-[length:var(--ds-text-secondary)] text-[var(--ds-text-2)]"
			aria-label="Machines not counted"
		>
			{errors.map((m) => (
				<li key={m.id}>
					{/* The daemon's reasons often name the machine ("mbp-b is asleep"). */}
					{m.error?.startsWith(m.name) ? m.error : `${m.name}: ${m.error}`}
				</li>
			))}
		</ul>
	);
}

export function Unpriced({
	records,
	models,
}: {
	records: number;
	models: string[];
}) {
	const [open, setOpen] = useState(false);
	return (
		<span className="inline-flex">
			<button
				type="button"
				className="inline-grid place-items-center border-0 bg-transparent p-0.5 text-[var(--ds-text-3)] cursor-pointer [&_svg]:h-3.5 [&_svg]:w-3.5"
				aria-expanded={open}
				aria-label="About unpriced usage"
				title="About unpriced usage"
				onClick={() => setOpen((o) => !o)}
			>
				<InfoIcon aria-hidden="true" />
			</button>
			{open && (
				<span
					className="absolute inset-x-0 top-full z-[3] mt-1 rounded-[var(--ds-radius-md)] border border-[var(--ds-border)] bg-[var(--ds-surface)] px-3 py-2 text-[var(--ds-text-2)] shadow-[var(--ds-shadow-md)]"
					role="note"
				>
					{plural(records, "response")} from models with no price are left out:{" "}
					{models.join(", ")}. Set a price from the model's row.
				</span>
			)}
		</span>
	);
}

export function ShareBar({ share }: { share: number }) {
	return (
		<span
			className="usage-bar block h-[3px] rounded-[2px] bg-[var(--ds-surface-2)]"
			aria-hidden="true"
		>
			<span
				className="block h-full rounded-[2px] bg-[var(--ds-text-3)]"
				style={{ width: `${Math.max(share > 0 ? 2 : 0, share * 100)}%` }}
			/>
		</span>
	);
}

function Totals({ items }: { items: [string, string][] }) {
	return (
		<section aria-labelledby="usage-totals">
			<h2 className="ds-label-cap m-0 mb-2" id="usage-totals">
				Totals
			</h2>
			<dl className="usage-totals">
				{items.map(([k, v]) => (
					<div key={k}>
						<dt>{k}</dt>
						<dd className="ds-num">{v}</dd>
					</div>
				))}
			</dl>
		</section>
	);
}

export function TypeShares({
	report,
	rows,
	metric,
}: {
	report: UsageReport;
	rows: UsageRow[];
	metric: Metric;
}) {
	const parts = useMemo(() => {
		if (metric === "cost") {
			const c = costByType(rows, report.prices);
			return [
				["Input", c.input],
				["Cache reads", c.cacheRead],
				["Cache writes", c.cacheWrite],
				["Output", c.output],
			] as [string, number][];
		}
		const t = rows.reduce(
			(a, r) => ({
				input: a.input + r.input + (r.inputUnspecified ?? 0),
				read: a.read + r.cacheRead,
				write: a.write + r.cacheWrite5m + r.cacheWrite1h,
				output: a.output + r.output,
			}),
			{ input: 0, read: 0, write: 0, output: 0 },
		);
		return [
			["Input", t.input],
			["Cache reads", t.read],
			["Cache writes", t.write],
			["Output", t.output],
		] as [string, number][];
	}, [report, rows, metric]);
	const all = parts.reduce((n, [, v]) => n + v, 0);
	if (all <= 0) return null;
	const fmt = metric === "cost" ? money : compact;
	return (
		<section aria-labelledby="usage-types">
			<h2 className="ds-label-cap m-0 mb-2" id="usage-types">
				{metric === "cost" ? "Cost by type" : "Tokens by type"}
			</h2>
			<div
				className="usage-stack flex h-2 overflow-hidden rounded-full bg-[var(--ds-surface-2)]"
				aria-hidden="true"
			>
				{parts.map(([k, v], i) => (
					<span
						key={k}
						data-part={i}
						style={{ width: `${(v / all) * 100}%` }}
					/>
				))}
			</div>
			<ul className="usage-legend m-0 mt-2 flex list-none flex-wrap gap-x-4 gap-y-1 p-0 text-[length:var(--ds-text-secondary)]">
				{parts.map(([k, v], i) => (
					<li key={k}>
						<span
							className="usage-swatch mr-1 inline-block h-2 w-2 rounded-[2px]"
							data-part={i}
							aria-hidden="true"
						/>
						{k} <span className="ds-num">{fmt(v)}</span>{" "}
						<span className="ds-muted">{percent(v / all)}</span>
					</li>
				))}
			</ul>
		</section>
	);
}

/** Shaped like the page, so nothing jumps when the report lands. */
export function UsageSkeleton() {
	return (
		<div className={USAGE_BODY} aria-busy="true">
			<span className="ds-sr">Loading usage</span>
			<section className="usage-top">
				<div className="usage-summary">
					<span className="block h-10 w-36 rounded-[var(--ds-radius-sm)] bg-[var(--ds-surface-2)]" />
					<span className="mt-2 mb-4 block h-3.5 w-48 rounded-[var(--ds-radius-sm)] bg-[var(--ds-surface-2)]" />
					{[0, 1, 2].map((i) => (
						<span
							key={i}
							className="mt-1 block h-10 rounded-[var(--ds-radius-sm)] bg-[var(--ds-surface-2)]"
						/>
					))}
				</div>
				<div className="usage-chart-wrap">
					<span className="block h-[244px] rounded-[var(--ds-radius-sm)] bg-[var(--ds-surface-2)]" />
				</div>
			</section>
			<div className="usage-totals">
				{[0, 1, 2, 3, 4].map((i) => (
					<span
						key={i}
						className="block h-10 rounded-[var(--ds-radius-sm)] bg-[var(--ds-surface-2)]"
					/>
				))}
			</div>
		</div>
	);
}

/** The desktop's main pane; the shell's Esc goes back (a sheet closes first). */
export function UsageDesktop() {
	return (
		<main className="ds-page" aria-label="Usage">
			<UsageView />
		</main>
	);
}
