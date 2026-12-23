import { BlockTitle, List, ListItem } from "konsta/react";
import { ChevronDownIcon, TriangleAlertIcon } from "lucide-react";
import { useState } from "react";
import { EmptyState } from "../../ds/index.ts";
import { navigate, type Route } from "../../lib/router.ts";
import { PageShell } from "../../mobile-ui/PageShell.tsx";
import {
	attention,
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
	DiagnosticsListStatus,
	factRows,
	LevelIcon,
	machineLine,
	passedLabel,
	StatusIcon,
	Text,
	useNow,
} from "./parts.tsx";

const LIST = { view: "page", name: "diagnostics" } satisfies Route;

function Machine({ m }: { m: MachineRow }) {
	const [open, setOpen] = useState(false);
	const now = useNow();
	const h = health(m);
	const todo = m.report ? attention(m.report.checks) : [];
	const ok = m.report ? passed(m.report.checks) : [];
	const facts = factRows(m);
	const rows = !!(m.upgrade || m.error || m.report);
	return (
		<section
			className="diag-machine ds-stack"
			aria-label={m.name}
			data-machine={m.name}
		>
			<BlockTitle className="diag-machine-head flex justify-between items-center flex-wrap gap-2">
				<span className="ds-num min-w-0 flex-1 [overflow-wrap:anywhere]">
					{machineLine(m, now) || "Not checked yet"}
				</span>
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

/** One machine: its problems, notes, passed checks and facts. */
export default function DiagnosticsMachinePhone({ id }: { id: string }) {
	const d = useDiagnostics(id);
	const m = d.machines.find((x) => x.machineId === id);
	return (
		<PageShell
			title={m?.name ?? "Machine"}
			subtitle={m?.self ? "This machine" : undefined}
			route={{ ...LIST, arg: id }}
			large={false}
			className="diag-phone-page"
			testId="diagnostics-machine"
		>
			<div className="diag diag-phone ds-stack min-w-0 pb-8 text-[var(--ds-text)]">
				<DiagnosticsListStatus list={d.list} inset />
				{m ? (
					<>
						<div className="diag-status-line">
							<CheckStatus d={d} />
							<CheckAgain d={d} />
						</div>
						<Machine m={m} />
					</>
				) : (
					d.list.data && (
						<EmptyState
							text="This machine is not in the list."
							action={{
								label: "Show all machines",
								onClick: () => navigate(LIST, { replace: true }),
							}}
						/>
					)
				)}
			</div>
		</PageShell>
	);
}
