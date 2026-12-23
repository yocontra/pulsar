import { ChevronDownIcon } from "lucide-react";
import type { PageProps } from "../../lib/registry.tsx";
import { navigate } from "../../lib/router.ts";
import { GroupedList, ListItem } from "../../mobile/ui/GroupedList.tsx";
import { PageShell } from "../../mobile/ui/PageShell.tsx";
import {
	type Diagnostics,
	health,
	type MachineGroup,
	type MachineRow,
	useDiagnostics,
} from "./model.ts";
import DiagnosticsMachinePhone from "./PhoneMachine.tsx";
import {
	CheckStatus,
	DiagnosticsBar,
	DiagnosticsListStatus,
	DiagnosticsSkew,
	FleetSummary,
	type MachineList,
	NoMatch,
	RowLine,
	SelfBadge,
	StatusIcon,
	useMachineList,
	useNow,
} from "./parts.tsx";

function Row({ m, now }: { m: MachineRow; now: number }) {
	const h = health(m);
	return (
		<ListItem
			link
			linkComponent="button"
			contentClassName="p-li-button diag-sum-row"
			titleWrapClassName="diag-row-wrap"
			media={<StatusIcon tone={h.tone} />}
			// The state is part of the title: it moves under the name when both do
			// not fit, and the chevron stays at the end of the first line.
			title={
				<span className="diag-row-title">
					<span className="inline-flex min-w-0 flex-wrap items-center gap-1.5 font-semibold [overflow-wrap:anywhere]">
						{m.name}
						<SelfBadge self={m.self} />
					</span>
					<span className={`diag-sum-state is-${h.tone} font-semibold`}>
						{h.label}
					</span>
				</span>
			}
			text={<RowLine m={m} now={now} />}
			linkProps={{
				type: "button",
				onClick: () =>
					navigate({ view: "page", name: "diagnostics", arg: m.machineId }),
				"data-summary": m.name,
			}}
		/>
	);
}

function Group({ g, l }: { g: MachineGroup; l: MachineList }) {
	const now = useNow();
	const title = `${g.label} (${g.machines.length})`;
	// Healthy machines are the long, quiet part of a fleet: one row opens them.
	if (g.id === "ok")
		return (
			<GroupedList label={title} className="diag-summary">
				<ListItem
					link
					linkComponent="button"
					chevron={false}
					contentClassName="p-li-button diag-group-row"
					media={<StatusIcon tone="ok" />}
					title={<span className="font-semibold">{g.label}</span>}
					after={
						<span className="inline-flex min-w-0 items-center gap-2">
							<span className="ds-num">{g.machines.length}</span>
							<ChevronDownIcon className="diag-chev" aria-hidden="true" />
						</span>
					}
					linkProps={{
						type: "button",
						onClick: () => l.setHealthyOpen(!l.healthyOpen),
						"aria-expanded": l.healthyOpen,
						"data-group": g.id,
					}}
				/>
				{l.healthyOpen &&
					g.machines.map((m) => <Row key={m.machineId} m={m} now={now} />)}
			</GroupedList>
		);
	return (
		<GroupedList title={title} className="diag-summary">
			{g.machines.map((m) => (
				<Row key={m.machineId} m={m} now={now} />
			))}
		</GroupedList>
	);
}

export function DiagnosticsPhoneView({ d }: { d: Diagnostics }) {
	const l = useMachineList(d);
	return (
		<div className="diag diag-phone ds-stack min-w-0 pb-8 text-[var(--ds-text)]">
			<DiagnosticsListStatus list={d.list} inset />
			<FleetSummary machines={d.machines} />
			<DiagnosticsBar d={d} l={l} inset />
			<div className="diag-status-line">
				<CheckStatus d={d} />
			</div>
			<DiagnosticsSkew d={d} older={l.older} setOlder={l.setOlder} inset />
			{d.machines.length > 0 && !l.machines.length ? (
				<NoMatch l={l} />
			) : (
				l.groups.map((g) => <Group key={g.id} g={g} l={l} />)
			)}
		</div>
	);
}

function DiagnosticsListPhone() {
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

/** `#/diagnostics` is the machine list; `#/diagnostics/<machine>` is one machine. */
export default function DiagnosticsPhone({ arg }: PageProps) {
	return arg ? <DiagnosticsMachinePhone id={arg} /> : <DiagnosticsListPhone />;
}
