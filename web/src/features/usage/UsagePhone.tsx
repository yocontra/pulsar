import { Block, BlockTitle, Card, List, ListItem } from "konsta/react";
import { useState } from "react";
import type { UsageReport } from "../../api/types.ts";
import { AgentAvatar, harnessName } from "../../ds/index.ts";
import {
	Skeleton,
	SkeletonGroup,
	SkeletonText,
} from "../../ds/ui/skeleton.tsx";
import { type ActionButton, showActions } from "../../lib/actions.ts";
import { PageShell } from "../../mobile-ui/PageShell.tsx";
import { PhoneSegmented } from "../../mobile-ui/SegmentedControl.tsx";
import { SheetShell } from "../../mobile-ui/SheetShell.tsx";
import {
	breakdownItems,
	harnessSubtitle,
	useUsageMetrics,
	useUsagePage,
} from "../../usage/data.ts";
import type { SheetFrame } from "../../usage/ModelSheet.tsx";
import {
	axisMoney,
	bucketLabel,
	type Filters,
	groupAmount,
	harnessesOf,
	METRICS,
	type Metric,
	PERIODS,
	usageSummary,
} from "../../usage/model.ts";
import {
	seriesColor,
	UsageChart,
	UsageLegend,
} from "../../usage/UsageChart.tsx";
import Limits from "../limits/Limits.tsx";
import {
	ChartSkeleton,
	MachineErrors,
	ShareBar,
	TypeShares,
	UsageEmptyText,
	UsageExcluded,
	UsageLoadError,
	UsageModals,
	UsageSummaryHeader,
} from "./UsageView.tsx";
import "../../usage/usage.css";
import "../../usage/usage-phone.css";

const PhoneFrame: SheetFrame = ({ title, onClose, children }) => {
	const [open, setOpen] = useState(true);
	return (
		<SheetShell
			className="p-usage-modal"
			open={open}
			onClose={() => setOpen(false)}
			onClosed={onClose}
			title={title}
			detents={[0, 0.75, 1]}
			initial={0.75}
			testId="usage-sheet"
		>
			<div className="usage usage-phone p-usage-sheet px-4 pt-0 pb-4 [overflow-wrap:anywhere] flex flex-col text-[var(--ds-text)] [container:usage/inline-size]">
				{children}
			</div>
		</SheetShell>
	);
};

export default function UsagePhone() {
	const page = useUsagePage();
	const { prefs, update, filters, setFilters, setModel, setPrices, q } = page;
	const report = q.data;
	const machineName = filters.machine
		? (report?.machines.find((m) => m.id === filters.machine)?.name ??
			filters.machine)
		: "All";
	const pick = (
		header: string,
		items: Array<{ id: string | null; name: string }>,
		current: string | null,
		onPick: (id: string | null) => void,
	) =>
		void showActions({
			header,
			buttons: items
				.map(
					(item): ActionButton => ({
						text: item.name,
						selected: item.id === current,
						handler: () => onPick(item.id),
					}),
				)
				.concat({ text: "Cancel", role: "cancel" }),
		});
	return (
		<PageShell
			route={{ view: "page", name: "usage" }}
			title="Usage"
			className="p-usage"
			testId="usage-page"
		>
			<div className="usage usage-phone [--p-usage-value-column:min(7rem,40%)] flex flex-col text-[var(--ds-text)] pb-2">
				<Block className="mt-1 my-3 flex flex-col gap-2.5">
					<PhoneSegmented
						label="Period"
						value={prefs.period}
						options={PERIODS}
						onChange={(period) => update({ period })}
					/>
					<PhoneSegmented
						label="Show"
						value={prefs.metric}
						options={METRICS}
						onChange={(metric) => update({ metric })}
					/>
				</Block>
				{q.isError && (
					<Block>
						<UsageLoadError
							onRetry={() => q.refetch()}
							error={q.error}
							cached={!!report}
						/>
					</Block>
				)}
				{!report && !q.isError && <PhoneUsageSkeleton />}
				{report && (
					<Body
						report={report}
						metric={prefs.metric}
						filters={filters}
						breakdown={prefs.breakdown}
						onBreakdown={(breakdown) => update({ breakdown })}
						onModel={setModel}
						dim={q.isPlaceholderData}
						machineName={machineName}
						harnessName={filters.harness ? harnessName(filters.harness) : "All"}
						onMachine={() =>
							pick(
								"Machine",
								[
									{ id: null, name: "All machines" },
									...(report?.machines ?? []),
								],
								filters.machine,
								(machine) => setFilters((f) => ({ ...f, machine })),
							)
						}
						onHarness={() =>
							pick(
								"Harness",
								[null, ...harnessesOf(report)].map((h) => ({
									id: h,
									name: h ? harnessName(h) : "All harnesses",
								})),
								filters.harness,
								(harness) => setFilters((f) => ({ ...f, harness })),
							)
						}
						onPrices={() => setPrices(true)}
					/>
				)}
			</div>
			<UsageModals page={page} frame={PhoneFrame} />
		</PageShell>
	);
}

function PhoneUsageSkeleton() {
	return (
		<SkeletonGroup label="Loading usage">
			<Block className="p-usage-summary my-4">
				<div className="usage-figure ds-num m-0 text-[2.1rem] leading-[1.15]">
					<SkeletonText w={4} />
				</div>
				<div className="mt-1 min-h-[max(2lh,44px)] text-[length:var(--ds-text-secondary)]">
					<SkeletonText w={6} />
					<SkeletonText w={4} />
				</div>
			</Block>
			<Card
				raised
				className="p-usage-chart"
				header={<Skeleton className="w-28 h-3" />}
			>
				<ChartSkeleton />
			</Card>
			<List strong inset>
				{["Machine", "Harness", "Model prices"].map((title) => (
					<ListItem
						key={title}
						title={title}
						after={<Skeleton className="w-16 h-3" />}
					/>
				))}
			</List>
		</SkeletonGroup>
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
	machineName,
	harnessName: harnessLabel,
	onMachine,
	onHarness,
	onPrices,
}: {
	report: UsageReport;
	metric: Metric;
	filters: Filters;
	breakdown: "model" | "day";
	onBreakdown: (b: "model" | "day") => void;
	onModel: (model: string) => void;
	dim: boolean;
	machineName: string;
	harnessName: string;
	onMachine: () => void;
	onHarness: () => void;
	onPrices: () => void;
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
	const { excluded } = usageSummary(metric, rows, t.sessions);
	const filterList = (
		<>
			{errors.length > 0 && (
				<Block className="my-3">
					<MachineErrors errors={errors} />
				</Block>
			)}

			<List strong inset aria-label="Usage filters">
				<ListItem
					link
					title="Machine"
					titleWrapClassName="p-usage-picker"
					after={machineName}
					onClick={onMachine}
					data-testid="usage-machine"
				/>
				<ListItem
					link
					title="Harness"
					titleWrapClassName="p-usage-picker"
					after={harnessLabel}
					onClick={onHarness}
					data-testid="usage-harness"
				/>
				<ListItem link title="Model prices" onClick={onPrices} />
			</List>
		</>
	);
	return (
		<div className={dim ? "opacity-40 delay-150" : undefined}>
			{!rows.length ? (
				<>
					{filterList}
					<Block className="my-4">
						<Limits report={report} filters={filters} />
					</Block>
					<Block>
						<UsageEmptyText report={report} />
					</Block>
				</>
			) : (
				<>
					<Block className="p-usage-summary my-4">
						<UsageSummaryHeader
							figure={summaryFigure}
							sessions={t.sessions}
							metric={metric}
							rows={rows}
							onPrices={onPrices}
							figureCls="text-[2.1rem] leading-[1.15]"
							subCls="mb-0 min-h-[max(2lh,44px)]"
							excluded={false}
						/>
					</Block>
					{/* The key and the note are under the chart: the chart keeps
					    the place that the loading shape gave it. */}
					<Card raised className="p-usage-chart" header={chartLabel}>
						<UsageChart
							buckets={chart.buckets}
							series={chart.series}
							label={chartLabel}
							format={fmt}
							axisFormat={metric === "cost" ? axisMoney : undefined}
							bucketLabel={(b) => bucketLabel(b, report.bucket)}
							name={harnessName}
						/>
						<UsageLegend
							keys={chart.series.map((s) => s.key)}
							name={harnessName}
						/>
						{excluded && (
							<UsageExcluded
								text={excluded}
								onPrices={metric === "cost" ? onPrices : undefined}
							/>
						)}
					</Card>
					{filterList}
					<Block className="my-4">
						<Limits report={report} filters={filters} />
					</Block>
					<BlockTitle>By harness</BlockTitle>
					<List strong inset aria-label="By harness">
						{harnesses.map((h) => (
							<ListItem
								key={h.key}
								media={
									<span className="inline-flex items-center gap-2">
										<span
											className="h-2 w-2 flex-none rounded-full"
											style={{ background: seriesColor(h.key) }}
											aria-hidden="true"
										/>
										<AgentAvatar harness={h.key} size="xs" />
									</span>
								}
								title={harnessName(h.key)}
								after={
									<span className="ds-num">{groupAmount(h, metric, fmt)}</span>
								}
								footer={harnessSubtitle(h, metric)}
							/>
						))}
					</List>
					<BlockTitle>Totals</BlockTitle>
					<Block>
						<dl className="m-0 grid grid-cols-2 gap-2">
							{totalItems.map(([k, v]) => (
								<div
									key={k}
									className="min-w-0 px-3 py-2.5 border border-border rounded-[var(--ds-radius-lg)] bg-card shadow-[var(--ds-shadow-xs,0_1px_2px_rgba(0,0,0,0.04))] in-[.k-material]:bg-muted [&>dt]:text-muted-foreground [&>dt]:text-[length:var(--ds-text-footnote)] [&>dd]:mt-0.5 [&>dd]:mb-0 [&>dd]:text-[length:var(--ds-text-headline)] [&>dd]:font-semibold [&>dd]:[overflow-wrap:anywhere]"
								>
									<dt>{k}</dt>
									<dd className="ds-num">{v}</dd>
								</div>
							))}
						</dl>
					</Block>
					<Block className="p-usage-types">
						<TypeShares report={report} rows={rows} metric={metric} />
					</Block>
					<BlockTitle>Breakdown</BlockTitle>
					<Block className="p-usage-bd">
						<PhoneSegmented
							label="Breakdown by"
							value={breakdown}
							options={[
								{ value: "model", label: "By model" },
								{
									value: "day",
									label: report.bucket === "hour" ? "By hour" : "By day",
								},
							]}
							onChange={onBreakdown}
						/>
					</Block>
					<List strong inset aria-label="Breakdown" className="usage-breakdown">
						{breakdownItems(rows, metric, report.bucket, breakdown, fmt).map(
							(item) => (
								<ListItem
									key={item.key}
									link={breakdown === "model"}
									linkComponent={breakdown === "model" ? "button" : undefined}
									contentClassName={
										breakdown === "model" ? "w-full text-start" : undefined
									}
									data-model={breakdown === "model" ? item.key : undefined}
									title={
										breakdown === "model" ? (
											<span className="p-usage-model">{item.label}</span>
										) : (
											item.label
										)
									}
									footer={
										<span className="p-usage-breakdown-value grid grid-cols-[minmax(0,1fr)_var(--p-usage-value-column)] items-center gap-2 text-[length:var(--ds-text-secondary)] text-[var(--ds-text-2)]">
											<ShareBar share={item.share} />
											<span className="ds-num text-end [overflow-wrap:anywhere]">
												{item.amount}
											</span>
										</span>
									}
									onClick={
										breakdown === "model" ? () => onModel(item.key) : undefined
									}
								/>
							),
						)}
					</List>
				</>
			)}
		</div>
	);
}
