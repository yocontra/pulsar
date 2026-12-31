import { ChartColumnIcon, InfoIcon } from "lucide-react";
import { useEffect, useMemo } from "react";
import type { UsagePeriod, UsageReport, UsageRow } from "../../api/types.ts";
import {
	AgentAvatar,
	EmptyState,
	ErrorState,
	harnessName,
	PageHeader,
	SectionHeader,
	SegmentedControl,
	Select,
} from "../../ds/index.ts";
import { Skeleton, SkeletonText } from "../../ds/ui/skeleton.tsx";
import {
	breakdownItems,
	harnessSubtitle,
	useUsageMetrics,
	useUsagePage,
} from "../../usage/data.ts";
import {
	ModelSheet,
	PricesSheet,
	type SheetFrame,
} from "../../usage/ModelSheet.tsx";
import {
	axisMoney,
	bucketLabel,
	compact,
	costByType,
	type Filters,
	filterRows,
	groupAmount,
	harnessesOf,
	METRICS,
	type Metric,
	machineGap,
	money,
	PERIODS,
	percent,
	usageSummary,
} from "../../usage/model.ts";
import { seriesColor, UsageChart } from "../../usage/UsageChart.tsx";
import Limits from "../limits/Limits.tsx";
import "../../usage/usage.css";

const USAGE_BODY =
	"flex flex-col gap-6 px-4 pt-5 pb-8 overflow-y-auto min-h-0 transition-opacity duration-[var(--ds-dur)] ease-out";
const isTyping = (t: EventTarget | null) =>
	t instanceof HTMLElement &&
	(t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName));

export function UsageLoadError({
	onRetry,
	cached,
	error,
}: {
	onRetry: () => unknown;
	cached?: boolean;
	error?: unknown;
}) {
	return (
		<div className="usage-load-error mx-4 mt-3 min-w-0">
			<ErrorState what="load usage" error={error} onRetry={onRetry} inline />
			{cached && (
				<p className="ds-muted m-0 mt-1 text-[length:var(--ds-text-secondary)]">
					The numbers below are saved data.
				</p>
			)}
		</div>
	);
}

export function UsageEmptyText({ report }: { report: UsageReport }) {
	if (report.scanning && !report.scannedAt)
		return (
			<p className="my-10 text-center text-[var(--ds-text-3)]" role="status">
				Reading session files…
			</p>
		);
	return (
		<EmptyState
			icon={<ChartColumnIcon />}
			text="No usage yet. It shows here after an agent's first reply."
		/>
	);
}

export function UsageSummaryHeader({
	figure,
	sessions,
	metric,
	rows,
	onPrices,
	figureCls,
	subCls,
	excluded = true,
}: {
	figure: string;
	sessions: number;
	metric: Metric;
	rows: UsageRow[];
	onPrices?: () => void;
	figureCls: string;
	subCls: string;
	/** False when the page shows `UsageExcluded` in another place. */
	excluded?: boolean;
}) {
	const summary = usageSummary(metric, rows, sessions);
	if (!excluded) summary.excluded = null;
	return (
		<>
			<p
				className={`usage-figure ds-num m-0 font-semibold tracking-[-0.02em] ${figureCls}`}
				data-testid="usage-total"
			>
				{figure}
			</p>
			<div
				className={`usage-sub mt-1 text-[length:var(--ds-text-secondary)] text-[var(--ds-text-3)] ${subCls}`}
			>
				<p>{summary.main}</p>
				{summary.excluded && <p>{summary.excluded}</p>}
				{summary.excluded && metric === "cost" && onPrices && (
					<button type="button" className="usage-link" onClick={onPrices}>
						Set model prices
					</button>
				)}
			</div>
		</>
	);
}

/** What the total leaves out, with the way to fix it. The phone shows it
 * under the chart: above it, the chart moved down when the data arrived. */
export function UsageExcluded({
	text,
	onPrices,
}: {
	text: string;
	onPrices?: () => void;
}) {
	return (
		<div className="usage-excluded text-[length:var(--ds-text-secondary)] text-[var(--ds-text-3)]">
			<p className="m-0">{text}</p>
			{onPrices && (
				<button type="button" className="usage-link" onClick={onPrices}>
					Set model prices
				</button>
			)}
		</div>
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

	useEffect(() => {
		const onKey = (e: KeyboardEvent) => {
			if (isTyping(e.target) || model || prices) return;
			const mod = e.metaKey || e.ctrlKey;
			if (mod && e.shiftKey && /^Digit[1-4]$/.test(e.code)) {
				e.preventDefault();
				return update({ period: PERIODS[Number(e.code.slice(5)) - 1]!.value });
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
			<PageHeader
				title="Usage"
				actions={
					<>
						<SegmentedControl
							className="usage-seg-period"
							label="Period"
							value={prefs.period}
							options={PERIODS}
							onChange={(period) => update({ period })}
						/>
						<Select
							wrapClassName="usage-compact hidden"
							aria-label="Period"
							title={`${mod}Shift+1 to 4`}
							value={prefs.period}
							onChange={(e) =>
								update({ period: e.currentTarget.value as UsagePeriod })
							}
							options={PERIODS}
						/>
						<SegmentedControl
							label="Show"
							value={prefs.metric}
							options={METRICS}
							onChange={(metric) => update({ metric })}
						/>
						<button
							type="button"
							className="ds-btn"
							onClick={() => setPrices(true)}
						>
							Model prices
						</button>
					</>
				}
			/>
			<div className="usage-filters" role="group" aria-label="Usage filters">
				<div className="usage-filter">
					<span aria-hidden="true">Machine</span>
					<Select
						aria-label="Machine"
						value={filters.machine ?? ""}
						onChange={(e) => {
							const value = e.currentTarget.value;
							setFilters((f) => ({ ...f, machine: value || null }));
						}}
					>
						<option value="">All machines</option>
						{report?.machines.map((m) => (
							<option key={m.id} value={m.id}>
								{m.name}
							</option>
						))}
					</Select>
				</div>
				<div className="usage-filter">
					<span aria-hidden="true">Harness</span>
					<Select
						aria-label="Harness"
						value={filters.harness ?? ""}
						onChange={(e) => {
							const value = e.currentTarget.value;
							setFilters((f) => ({ ...f, harness: value || null }));
						}}
					>
						<option value="">All harnesses</option>
						{[
							...new Set([
								...harnessesOf(report),
								...(filters.harness ? [filters.harness] : []),
							]),
						].map((h) => (
							<option key={h} value={h}>
								{harnessName(h)}
							</option>
						))}
					</Select>
				</div>
			</div>
			{q.isError && (
				<UsageLoadError
					cached={!!report}
					error={q.error}
					onRetry={() => q.refetch()}
				/>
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
					onPrices={() => setPrices(true)}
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
	onPrices,
	dim,
}: {
	report: UsageReport;
	metric: Metric;
	filters: Filters;
	breakdown: "model" | "day";
	onBreakdown: (b: "model" | "day") => void;
	onModel: (model: string) => void;
	onPrices: () => void;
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
	const bodyCls = `${USAGE_BODY}${dim ? " opacity-40 delay-150" : ""}`;
	if (!rows.length)
		return (
			<div className={bodyCls}>
				<MachineErrors errors={errors} />
				<Limits report={report} filters={filters} />
				<UsageEmptyText report={report} />
			</div>
		);
	return (
		<div className={bodyCls}>
			<section className="usage-top">
				<div className="usage-summary">
					<UsageSummaryHeader
						figure={summaryFigure}
						sessions={t.sessions}
						metric={metric}
						rows={rows}
						onPrices={onPrices}
						figureCls="text-[36px] leading-[40px]"
						subCls="mb-4"
					/>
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
								{metric === "cost" && !h.priced ? (
									<button
										type="button"
										className="usage-link"
										title="Set a price for this harness's models"
										onClick={onPrices}
									>
										No price
									</button>
								) : (
									<span className="ds-num">{groupAmount(h, metric, fmt)}</span>
								)}
								<span className="col-[3/-1] min-w-0 text-[length:var(--ds-text-caption)] text-[var(--ds-text-3)] [overflow-wrap:anywhere]">
									{harnessSubtitle(h, metric)}
								</span>
							</li>
						))}
					</ul>
				</div>
				<div className="usage-chart-wrap min-w-0">
					<SectionHeader title={chartLabel} />
					<UsageChart
						buckets={chart.buckets}
						series={chart.series}
						label={chartLabel}
						format={fmt}
						axisFormat={metric === "cost" ? axisMoney : undefined}
						bucketLabel={(b) => bucketLabel(b, report.bucket)}
						name={harnessName}
					/>
				</div>
			</section>
			<MachineErrors errors={errors} />
			<Limits report={report} filters={filters} />
			<section aria-labelledby="usage-totals">
				<SectionHeader title="Totals" id="usage-totals" />
				<dl className="usage-totals">
					{totalItems.map(([k, v]) => (
						<div key={k}>
							<dt>{k}</dt>
							<dd className="ds-num">{v}</dd>
						</div>
					))}
				</dl>
			</section>
			<TypeShares report={report} rows={rows} metric={metric} />
			<section className="usage-breakdown" aria-labelledby="usage-bd">
				<SectionHeader
					title="Breakdown"
					id="usage-bd"
					actions={
						<SegmentedControl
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
					}
				/>
				<ul className="m-0 list-none p-0">
					{breakdownItems(rows, metric, report.bucket, breakdown, fmt).map(
						(item) => {
							const inner = (
								<>
									<span className="usage-row-name ds-ellipsis">
										{item.label}
									</span>
									<ShareBar share={item.share} />
									<span className="ds-num">{item.amount}</span>
								</>
							);
							return (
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
											title={item.key}
											onClick={() => onModel(item.key)}
										>
											{inner}
										</button>
									) : (
										inner
									)}
								</li>
							);
						},
					)}
				</ul>
			</section>
		</div>
	);
}

export function MachineErrors({ errors }: { errors: UsageReport["machines"] }) {
	if (!errors.length) return null;
	return (
		<div className="usage-gaps ds-banner">
			<InfoIcon aria-hidden="true" />
			<div className="min-w-0">
				<p>Not counted, so the totals may be low:</p>
				<ul aria-label="Machines not counted">
					{errors.map((m) => (
						<li key={m.id}>
							{m.name} {machineGap(m.error)}
						</li>
					))}
				</ul>
			</div>
		</div>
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
				write:
					a.write +
					r.cacheWrite5m +
					r.cacheWrite1h +
					(r.cacheWriteUnspecified ?? 0),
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
			<SectionHeader
				title={metric === "cost" ? "Cost by type" : "Tokens by type"}
				id="usage-types"
			/>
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
			<ul className="usage-legend m-0 mt-2 flex min-w-0 list-none flex-wrap gap-x-4 gap-y-1 p-0 text-[length:var(--ds-text-secondary)] [overflow-wrap:anywhere]">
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

export function ChartSkeleton() {
	return (
		<div className="usage-chart">
			<div className="usage-chart-y">
				<Skeleton className="w-7 h-3" />
				<Skeleton className="w-5 h-3" />
			</div>
			<div className="grid grid-cols-7 grid-rows-1 items-end gap-2">
				{[35, 58, 44, 70, 55, 81, 72].map((height) => (
					<Skeleton
						key={height}
						className="w-full"
						style={{ height: `${height}%` }}
					/>
				))}
			</div>
			<div className="col-start-2 h-5">
				<SkeletonText w={9} />
			</div>
		</div>
	);
}
const skel = "ds-sk block rounded-[var(--ds-radius-sm)]";
export function UsageSkeleton() {
	return (
		<div className={`${USAGE_BODY} ds-sk-group`} role="status" aria-busy="true">
			<span className="ds-sr">Loading usage</span>
			<section className="usage-top">
				<div className="usage-summary">
					<span className={`${skel} h-10 w-36`} />
					<span className={`${skel} mt-2 mb-4 h-3.5 w-48`} />
					{[0, 1, 2].map((i) => (
						<span key={i} className={`${skel} mt-1 h-10`} />
					))}
				</div>
				<div className="usage-chart-wrap">
					{/* The box of SectionHeader, so the chart does not move. */}
					<div className="ds-section-head">
						<h2 className="ds-section-title">
							<span className="ds-sr">Usage chart</span>
							<SkeletonText w={3} />
						</h2>
					</div>
					<ChartSkeleton />
				</div>
			</section>
			<div className="usage-totals">
				{[0, 1, 2, 3, 4, 5].map((i) => (
					<span key={i} className={`${skel} h-10`} />
				))}
			</div>
		</div>
	);
}

export const UsageDesktop = () => (
	<main className="ds-page" aria-label="Usage">
		<UsageView />
	</main>
);
