import { BlockTitle, List, ListItem } from "konsta/react";
import { ChevronDownIcon, TriangleAlertIcon } from "lucide-react";
import { useState } from "react";
import { GroupedList } from "../../mobile/ui/GroupedList.tsx";
import { PageShell } from "../../mobile/ui/PageShell.tsx";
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
	passedLabel,
	SelfBadge,
	StatusIcon,
	showMachine,
	Text,
	useNow,
	useShown,
} from "./parts.tsx";

function Summary({ d, machines }: { d: Diagnostics; machines: MachineRow[] }) {
	const now = useNow();
	if (!machines.length) return null;
	return (
		<GroupedList
			title="Machines"
			footer={<CheckStatus d={d} />}
			className="diag-summary"
		>
			{machines.map((m) => {
				const h = health(m);
				return (
					<ListItem
						key={m.machineId}
						link
						linkComponent="button"
						chevron={false}
						contentClassName="p-li-button diag-sum-row"
						media={<StatusIcon tone={h.tone} />}
						title={
							<span className="inline-flex min-w-0 flex-wrap items-center gap-1.5 font-semibold [overflow-wrap:anywhere]">
								{m.name}
								<SelfBadge self={m.self} />
							</span>
						}
						text={
							<span className="ds-muted ds-num">{machineLine(m, now)}</span>
						}
						after={
							<span className={`diag-sum-state is-${h.tone} font-semibold`}>
								{h.label}
							</span>
						}
						linkProps={{
							type: "button",
							onClick: () => showMachine(m),
							"data-summary": m.name,
						}}
					/>
				);
			})}
		</GroupedList>
	);
}

function Machine({ m }: { m: MachineRow }) {
	const [open, setOpen] = useState(false);
	const h = health(m);
	const id = machineAnchor(m);
	const todo = m.report ? attention(m.report.checks) : [];
	const ok = m.report ? passed(m.report.checks) : [];
	const facts = factRows(m);
	const rows = !!(m.upgrade || m.error || m.report);
	return (
		<section
			className="diag-machine ds-stack scroll-mt-16"
			aria-labelledby={id}
			data-machine={m.name}
		>
			<BlockTitle className="diag-machine-head flex justify-between items-center flex-wrap gap-2">
				<h2
					id={id}
					className="diag-machine-name m-0 flex min-w-0 flex-1 flex-wrap items-center gap-2 [overflow-wrap:anywhere] focus:outline-none focus-visible:outline-2 focus-visible:outline-[var(--ds-focus,var(--ds-accent))] focus-visible:outline-offset-2 focus-visible:rounded-[4px]"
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
					<span className={`diag-health is-${h.tone}`}>{h.label}</span>
				)}
			</BlockTitle>
			{rows && (
				<List strong inset className="diag-card">
					{m.upgrade && (
						<ListItem
							strongTitle={false}
							media={
								<span className="diag-level is-note">
									<TriangleAlertIcon aria-hidden="true" />
								</span>
							}
							title={
								<span className="diag-upgrade" role="note">
									<Text text={m.upgrade} />
								</span>
							}
						/>
					)}
					{m.error && (
						<ListItem
							strongTitle={false}
							media={<StatusIcon tone="unknown" />}
							title={
								<span className="diag-error">
									<span className="diag-sr ds-sr">No report: </span>
									{plainCheck(m.error)}
								</span>
							}
						/>
					)}
					{todo.map((c, i) => (
						<ListItem
							key={i}
							className={`diag-check is-${c.level}`}
							data-level={c.level}
							strongTitle={false}
							media={<LevelIcon level={c.level} />}
							title={<CheckBody c={c} />}
						/>
					))}
					{ok.length > 0 && (
						<ListItem
							link
							linkComponent="button"
							chevron={false}
							contentClassName="p-li-button diag-passed-toggle"
							strongTitle={false}
							media={<LevelIcon level="ok" />}
							title={
								<span className="text-[var(--ds-text)]">
									{passedLabel(ok.length)}
								</span>
							}
							after={
								<ChevronDownIcon className="diag-chev" aria-hidden="true" />
							}
							linkProps={{
								type: "button",
								onClick: () => setOpen(!open),
								"aria-expanded": open,
							}}
						/>
					)}
					{open &&
						grouped(ok).flatMap(([group, checks]) => [
							<ListItem
								key={group}
								groupTitle
								className="diag-group"
								title={
									<h3 className="m-0 [font:inherit]">
										{GROUP_LABEL[group] ?? group}
									</h3>
								}
							/>,
							...checks.map((c, i) => (
								<ListItem
									key={`${group}-${i}`}
									className="diag-check is-ok"
									data-level="ok"
									strongTitle={false}
									media={<LevelIcon level="ok" />}
									title={<CheckBody c={c} detail={false} />}
								/>
							)),
						])}
				</List>
			)}
			{facts.length > 0 && (
				<List strong inset className="diag-facts">
					{facts.map(([k, v]) => (
						<ListItem
							key={k}
							strongTitle={false}
							className="diag-fact"
							titleWrapClassName="diag-fact-wrap"
							title={k}
							after={<span className="diag-fact-value">{v}</span>}
						/>
					))}
				</List>
			)}
		</section>
	);
}

export function DiagnosticsPhoneView({ d }: { d: Diagnostics }) {
	const { list } = d;
	const { shown, setShown, problems, machines } = useShown(d);
	return (
		<div className="diag diag-phone ds-stack min-w-0 pb-8 text-[var(--ds-text)]">
			<DiagnosticsListStatus list={list} inset />
			<FleetSummary machines={d.machines} />
			<DiagnosticsBar
				d={d}
				shown={shown}
				setShown={setShown}
				problems={problems}
				inset
			/>
			<DiagnosticsSkew d={d} inset />
			{shown === "problems" && !machines.length ? (
				<NoProblems onAll={() => setShown("all")} />
			) : (
				<>
					<Summary d={d} machines={machines} />
					{machines.map((m) => (
						<Machine key={m.machineId} m={m} />
					))}
				</>
			)}
		</div>
	);
}

export default function DiagnosticsPhone() {
	const d = useDiagnostics();
	return (
		<PageShell
			title="Diagnostics"
			route={{ view: "page", name: "diagnostics" }}
			large={false}
			className="diag-phone-page"
			testId="diagnostics"
		>
			<DiagnosticsPhoneView d={d} />
		</PageShell>
	);
}
