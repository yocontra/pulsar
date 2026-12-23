import { ChevronRightIcon } from "lucide-react";
import { useState } from "react";
import { PageHeader } from "../../ds/index.ts";
import {
	attention,
	type Diagnostics,
	GROUP_LABEL,
	grouped,
	health,
	type MachineRow,
	passed,
	plainCheck,
	useDiagnostics,
} from "./model.ts";
import {
	CheckAgain,
	CheckBody,
	CheckStatus,
	DiagnosticsBar,
	DiagnosticsListStatus,
	DiagnosticsSkew,
	FleetSummary,
	factRows,
	LevelIcon,
	machineAnchor,
	machineLine,
	NoProblems,
	Notice,
	passedLabel,
	SelfBadge,
	StatusIcon,
	showMachine,
	Text,
	useNow,
	useShown,
} from "./parts.tsx";

function Summary({ machines }: { machines: MachineRow[] }) {
	const now = useNow();
	if (!machines.length) return null;
	return (
		<ul className="d-card diag-summary overflow-hidden" aria-label="Machines">
			{machines.map((m) => {
				const h = health(m);
				return (
					<li key={m.machineId}>
						<button
							type="button"
							className="diag-sum-row ds-btn-reset flex w-full min-h-[56px] items-center gap-3 rounded-lg px-3 py-2.5 text-left hover:bg-[var(--d-hover,var(--ds-surface-2))]"
							data-summary={m.name}
							onClick={() => showMachine(m)}
						>
							<StatusIcon tone={h.tone} />
							<span className="ds-stack flex-1 gap-0.5">
								<span className="inline-flex min-w-0 flex-wrap items-center gap-1.5 font-semibold [overflow-wrap:anywhere]">
									{m.name}
									<SelfBadge self={m.self} />
								</span>
								<span className="ds-muted ds-num">{machineLine(m, now)}</span>
							</span>
							<span
								className={`diag-sum-state is-${h.tone} flex-none text-[var(--ds-text-2)] text-[length:var(--ds-text-secondary)] font-semibold`}
							>
								{h.label}
							</span>
						</button>
					</li>
				);
			})}
		</ul>
	);
}

function Machine({ m, d }: { m: MachineRow; d: Diagnostics }) {
	const [open, setOpen] = useState(false);
	const h = health(m);
	const id = machineAnchor(m);
	const todo = m.report ? attention(m.report.checks) : [];
	const ok = m.report ? passed(m.report.checks) : [];
	const facts = factRows(m);
	return (
		<section
			className="diag-machine ds-stack mt-3 gap-3 scroll-mt-16"
			aria-labelledby={id}
			data-machine={m.name}
		>
			<header className="diag-machine-head flex flex-wrap items-center gap-x-3 gap-y-2">
				<h2
					id={id}
					className="diag-machine-name m-0 flex min-w-0 flex-1 flex-wrap items-center gap-2 text-[length:var(--ds-text-headline,16px)] font-semibold [overflow-wrap:anywhere] scroll-mt-16 focus:outline-none focus-visible:outline-2 focus-visible:outline-[var(--ds-focus,var(--ds-accent))] focus-visible:outline-offset-2 focus-visible:rounded-[4px]"
					tabIndex={-1}
				>
					{m.name}
					<SelfBadge self={m.self} />
				</h2>
				{m.checking ? (
					<span className="diag-health is-checking" role="status">
						<StatusIcon tone="checking" />
						Checking…
					</span>
				) : (
					<span className={`diag-health is-${h.tone}`}>
						<StatusIcon tone={h.tone} />
						{h.label}
					</span>
				)}
			</header>
			{m.upgrade && (
				<Notice className="diag-upgrade">
					<Text text={m.upgrade} />
				</Notice>
			)}
			{m.error && (
				<p className="diag-error m-0 flex flex-wrap items-center gap-2 text-[length:var(--ds-text-secondary)] [overflow-wrap:anywhere]">
					<span className="min-w-0 flex-1 basis-48">
						<span className="diag-sr ds-sr">No report: </span>
						{plainCheck(m.error)}
					</span>
					<CheckAgain d={d} />
				</p>
			)}
			{m.report && (
				<ul className="d-card diag-card overflow-hidden">
					{todo.length > 0 && (
						<li>
							<ul className="diag-checks diag-problems m-0 flex list-none flex-col p-0">
								{todo.map((c, i) => (
									<li
										key={i}
										className={`diag-check is-${c.level} flex items-start gap-3 px-3 py-2.5 text-[13.5px] leading-[1.45]`}
										data-level={c.level}
									>
										<LevelIcon level={c.level} />
										<CheckBody c={c} />
									</li>
								))}
							</ul>
						</li>
					)}
					{ok.length > 0 && (
						<li>
							<button
								type="button"
								className="diag-passed-toggle ds-btn-reset flex min-h-[44px] w-full items-center gap-3 rounded-lg px-3 py-2 text-left text-[13.5px] text-[var(--ds-text-2)] hover:bg-[var(--d-hover,var(--ds-surface-2))]"
								aria-expanded={open}
								aria-controls={`${id}-passed`}
								onClick={() => setOpen(!open)}
							>
								<LevelIcon level="ok" />
								<span className="flex-1">{passedLabel(ok.length)}</span>
								<ChevronRightIcon
									className="diag-chev flex-none"
									aria-hidden="true"
								/>
							</button>
							{open && (
								<div
									id={`${id}-passed`}
									className="diag-passed flex flex-col gap-2 pb-2 pl-[30px]"
								>
									{grouped(ok).map(([group, checks]) => (
										<div key={group} className="diag-group">
											<h3 className="mt-2 mb-0 ml-3 text-[11px] font-semibold tracking-[0.04em] text-[var(--ds-text-3)] uppercase">
												{GROUP_LABEL[group] ?? group}
											</h3>
											<ul className="diag-checks m-0 flex list-none flex-col p-0">
												{checks.map((c, i) => (
													<li
														key={i}
														className="diag-check is-ok flex items-start gap-3 px-3 py-[5px] text-[13.5px] leading-[1.45]"
														data-level="ok"
													>
														<LevelIcon level="ok" />
														<CheckBody c={c} detail={false} />
													</li>
												))}
											</ul>
										</div>
									))}
								</div>
							)}
						</li>
					)}
				</ul>
			)}
			{facts.length > 0 && (
				<dl className="diag-facts m-0 grid grid-cols-[repeat(auto-fill,minmax(160px,1fr))] gap-x-4 gap-y-3 px-1 pt-1">
					{facts.map(([k, v]) => (
						<div key={k} className="min-w-0">
							<dt className="text-[11px] tracking-[0.04em] text-[var(--ds-text-3)] uppercase">
								{k}
							</dt>
							<dd className="ds-num mt-0.5 mb-0 text-[length:var(--ds-text-secondary)] [overflow-wrap:anywhere]">
								{v}
							</dd>
						</div>
					))}
				</dl>
			)}
		</section>
	);
}

export function DiagnosticsView({ d }: { d: Diagnostics }) {
	const { list } = d;
	const { shown, setShown, problems, machines } = useShown(d);
	return (
		<div className="diag diag-desktop ds-stack min-w-0 text-[var(--ds-text)]">
			<PageHeader
				title="Diagnostics"
				className="sticky top-0 z-[1]"
				actions={<CheckStatus d={d} />}
			/>
			<div className="mx-auto flex w-full min-w-0 max-w-[880px] flex-col gap-4 px-4 pt-5 pb-6 box-border">
				<DiagnosticsListStatus list={list} />
				<FleetSummary machines={d.machines} />
				<DiagnosticsBar
					d={d}
					shown={shown}
					setShown={setShown}
					problems={problems}
				/>
				<DiagnosticsSkew d={d} />
				{shown === "problems" && !machines.length ? (
					<NoProblems onAll={() => setShown("all")} />
				) : (
					<>
						<Summary machines={machines} />
						{machines.map((m) => (
							<Machine key={m.machineId} m={m} d={d} />
						))}
					</>
				)}
			</div>
		</div>
	);
}

export function DiagnosticsDesktop() {
	const d = useDiagnostics();
	return (
		<main className="ds-page" aria-label="Diagnostics">
			<DiagnosticsView d={d} />
		</main>
	);
}
