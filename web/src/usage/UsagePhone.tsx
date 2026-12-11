/**
 * The Usage tab on the phone (Konsta inside a TabShell): the period and
 * Cost/Tokens as segmented controls, the total, a full-width chart card,
 * machine and harness pickers as list rows, the per-harness rows, totals as
 * a two-column grid, cost by type, and the By model / By day breakdown. A
 * model opens its sheet. Live: the report re-reads on `usage` notices
 * (data.ts), so there is no refresh control.
 */
import { Block, BlockTitle, Card, List, ListItem } from "konsta/react";
import { useState } from "react";
import type { UsageReport } from "../api/types.ts";
import { AgentAvatar, harnessName, plural } from "../ds/index.ts";
import Limits from "../features/limits/Limits.tsx";
import { type ActionButton, showActions } from "../mobile/ui/actions.ts";
import { TabShell } from "../mobile/ui/PageShell.tsx";
import { PhoneSegmented } from "../mobile/ui/SegmentedControl.tsx";
import { SheetShell } from "../mobile/ui/SheetShell.tsx";
import {
	breakdownItems,
	harnessSubtitle,
	useUsageMetrics,
	useUsagePage,
} from "./data.ts";
import type { SheetFrame } from "./ModelSheet.tsx";
import {
	bucketLabel,
	type Filters,
	harnessesOf,
	METRICS,
	type Metric,
	PERIODS,
	usageSourceLabel,
	value,
} from "./model.ts";
import { seriesColor, UsageChart } from "./UsageChart.tsx";
import {
	MachineErrors,
	ShareBar,
	TypeShares,
	Unpriced,
	UsageLoadError,
	UsageModals,
	UsageSkeleton,
} from "./UsageView.tsx";
import "./usage.css";
import "./usage-phone.css";

/** ModelSheet and PricesSheet in the phone's sheet (IonModal + Konsta). */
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
			<div className="usage usage-phone px-4 pt-0 pb-4 [overflow-wrap:anywhere] flex flex-col text-[var(--ds-text)] [container:usage/inline-size]">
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
						text: item.id === current ? `${item.name} ✓` : item.name,
						handler: () => onPick(item.id),
					}),
				)
				.concat({ text: "Cancel", role: "cancel" }),
		});
	return (
		<TabShell title="Usage" className="p-usage" testId="usage-page">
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
				{!report && q.isError && (
					<Block>
						<UsageLoadError onRetry={() => void q.refetch()} />
					</Block>
				)}
				{!report && !q.isError && (
					<Block>
						<UsageSkeleton />
					</Block>
				)}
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
		</TabShell>
	);
}

/** Keep the value with its bar so the label can use the whole line. */
function BreakdownValue({ share, amount }: { share: number; amount: string }) {
	return (
		<span className="p-usage-breakdown-value grid grid-cols-[minmax(0,1fr)_var(--p-usage-value-column)] items-center gap-2 text-[length:var(--ds-text-secondary)] text-[var(--ds-text-2)]">
			<ShareBar share={share} />
			<span className="ds-num text-end [overflow-wrap:anywhere]">{amount}</span>
		</span>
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
	const filterList = (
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
	);
	return (
		<div className={dim ? "opacity-40 delay-150" : undefined}>
			{errors.length > 0 && (
				<Block className="my-3">
					<MachineErrors errors={errors} />
				</Block>
			)}
			{rows.length === 0 ? (
				<>
					{filterList}
					<Block className="my-4">
						<Limits report={report} />
					</Block>
					<Block>
						<p
							className="my-10 text-center text-[var(--ds-text-3)]"
							role="status"
						>
							{report.scanning && !report.scannedAt
								? "Reading session files…"
								: "No usage yet."}
						</p>
					</Block>
				</>
			) : (
				<>
					<Block className="p-usage-summary my-4">
						<p
							className="usage-figure ds-num m-0 text-[2.1rem] leading-[1.15] font-semibold tracking-[-0.02em]"
							data-testid="usage-total"
						>
							{summaryFigure}
						</p>
						<p className="usage-sub relative mt-1 mb-0 flex flex-wrap items-center gap-1 text-[length:var(--ds-text-secondary)] text-[var(--ds-text-3)]">
							{plural(t.sessions, "session")} · {usageSourceLabel(metric, rows)}
							{metric === "cost" && t.unpricedRecords > 0 && (
								<Unpriced
									records={t.unpricedRecords}
									models={t.unpricedModels}
								/>
							)}
						</p>
					</Block>
					<Card raised className="p-usage-chart" header={chartLabel}>
						<UsageChart
							buckets={chart.buckets}
							series={chart.series}
							label={chartLabel}
							format={fmt}
							bucketLabel={(b) => bucketLabel(b, report.bucket)}
							name={harnessName}
						/>
					</Card>
					{filterList}
					<Block className="my-4">
						<Limits report={report} />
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
									<span className="ds-num">
										{fmt(value(metric, h.cost, h.tokens))}
									</span>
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
									className="min-w-0 px-3 py-2.5 border border-border rounded-[14px] bg-card shadow-[var(--ds-shadow-xs,0_1px_2px_rgba(0,0,0,0.04))] in-[.k-material]:rounded-[16px] in-[.k-material]:bg-muted [&>dt]:text-muted-foreground [&>dt]:text-[length:var(--ds-text-footnote)] [&>dd]:mt-0.5 [&>dd]:mb-0 [&>dd]:text-[length:var(--ds-text-headline)] [&>dd]:font-semibold [&>dd]:[overflow-wrap:anywhere]"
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
										<BreakdownValue share={item.share} amount={item.amount} />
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
