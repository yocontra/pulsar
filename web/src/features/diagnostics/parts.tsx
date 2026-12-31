import {
	CheckIcon,
	CircleAlertIcon,
	CircleCheckIcon,
	CircleDashedIcon,
	CircleXIcon,
	CopyIcon,
	LoaderCircleIcon,
	TriangleAlertIcon,
} from "lucide-react";
import { type ReactNode, useEffect, useRef, useState } from "react";
import type { DiagCheck, DiagLevel } from "../../api/types.ts";
import { useListFilter } from "../../components/ListFilter.tsx";
import { useNow } from "../../data/clock.ts";
import {
	ago,
	EmptyState,
	ErrorState,
	LoadingRows,
	SegmentedControl,
} from "../../ds/index.ts";
import { showToast } from "../../lib/store.ts";
import {
	certLabel,
	type Diagnostics,
	fixParts,
	GROUP_LABEL,
	type Health,
	hasProblem,
	healthyOpen,
	type MachineRow,
	machineGroups,
	olderText,
	pickMachines,
	rowProblem,
	type Shown,
	spans,
	TAILSCALE_LABEL,
	uptime,
} from "./model.ts";
import "./diagnostics.css";
import { plural } from "../../lib/format.ts";

const LEVEL_LABEL: Record<DiagLevel, string> = {
	ok: "Passed",
	note: "Note",
	bad: "Problem",
};

export const machineAnchor = (m: MachineRow) =>
	`diag-m-${m.machineId.replace(/[^A-Za-z0-9_-]/g, "")}`;

export function showMachine(m: MachineRow) {
	const h = document.getElementById(machineAnchor(m));
	if (!h) return;
	const smooth = !matchMedia("(prefers-reduced-motion: reduce)").matches;
	h.scrollIntoView({ block: "start", behavior: smooth ? "smooth" : "auto" });
	h.focus({ preventScroll: true });
}

export function Text({ text }: { text: string }) {
	return (
		<>
			{spans(text).map((s, i) =>
				s.code ? <code key={i}>{s.text}</code> : <span key={i}>{s.text}</span>,
			)}
		</>
	);
}

export function LevelIcon({ level }: { level: DiagLevel }) {
	const Icon =
		level === "ok"
			? CircleCheckIcon
			: level === "bad"
				? CircleXIcon
				: CircleAlertIcon;
	return (
		<span className={`diag-level is-${level}`}>
			<Icon aria-hidden="true" />
			<span className="diag-sr ds-sr">{LEVEL_LABEL[level]}: </span>
		</span>
	);
}

export function StatusIcon({ tone }: { tone: Health }) {
	const Icon =
		tone === "ok"
			? CircleCheckIcon
			: tone === "problems"
				? CircleXIcon
				: tone === "notes"
					? CircleAlertIcon
					: tone === "checking"
						? LoaderCircleIcon
						: CircleDashedIcon;
	return (
		<span className={`diag-status is-${tone}`} aria-hidden="true">
			<Icon className={tone === "checking" ? "ds-spin-anim" : undefined} />
		</span>
	);
}

export function SelfBadge({ self }: { self: boolean }) {
	return self ? (
		<span className="ds-pill min-w-0 text-[length:var(--ds-text-caption)] font-medium">
			This machine
		</span>
	) : null;
}

function CopyButton({ text }: { text: string }) {
	const [done, setDone] = useState(false);
	const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
	useEffect(() => () => clearTimeout(timer.current), []);
	const copy = async () => {
		try {
			await navigator.clipboard.writeText(text);
			showToast("Copied command");
			setDone(true);
			clearTimeout(timer.current);
			timer.current = setTimeout(() => setDone(false), 1500);
		} catch {
			showToast("Couldn't copy the command", "warn");
		}
	};
	return (
		<button
			type="button"
			className="diag-copy ds-btn-reset ds-focus-ring inline-flex flex-none items-center gap-1 min-h-[28px] px-2 rounded-md text-xs font-semibold text-[var(--ds-link,var(--ds-text-2))] hover:bg-[var(--ds-surface-2)] [&_svg]:size-3.5"
			aria-label={`Copy ${text}`}
			onClick={() => void copy()}
		>
			{done ? (
				<CheckIcon aria-hidden="true" />
			) : (
				<CopyIcon aria-hidden="true" />
			)}
			<span aria-hidden="true">{done ? "Copied" : "Copy"}</span>
		</button>
	);
}

export function Fix({ fix }: { fix: string }) {
	return (
		<span className="diag-fix mt-1 text-[0.93em] leading-[1.9] text-[var(--ds-text-2)]">
			<span className="font-semibold">Fix: </span>
			{fixParts(fix).map((p, i) =>
				p.command ? (
					<span
						key={i}
						className="diag-cmd inline-flex max-w-full items-center gap-0.5 rounded-lg border border-[var(--ds-border)] bg-[var(--ds-code-inline-bg)] py-0.5 pr-0.5 pl-2.5 align-middle leading-[1.4]"
					>
						<code>{p.text}</code>
						<CopyButton text={p.text} />
					</span>
				) : p.code ? (
					<code key={i}>{p.text}</code>
				) : (
					<span key={i}>{p.text}</span>
				),
			)}
		</span>
	);
}

export function CheckBody({
	c,
	detail = true,
}: {
	c: DiagCheck;
	detail?: boolean;
}) {
	return (
		<span className="diag-check-body ds-stack gap-[3px] [overflow-wrap:anywhere]">
			<span className="diag-check-text text-[var(--ds-text)]">
				<Text text={c.text} />
			</span>
			{detail && (
				<span className="text-[0.86em] text-[var(--ds-text-3)]">
					{GROUP_LABEL[c.group] ?? c.group}
				</span>
			)}
			{c.fix && <Fix fix={c.fix} />}
		</span>
	);
}

export function factRows(m: MachineRow): [string, string][] {
	const r = m.report;
	if (!r) return [];
	const ts = r.facts.tailscale;
	const lag = r.eventLoop;
	const rows: [string, string][] = [
		["Pulsar", r.version],
		["Uptime", uptime(r.uptimeS)],
		[
			"Event loop",
			lag
				? `p99 ${Math.round(lag.p99)} ms, max ${Math.round(lag.max)} ms${lag.stalls ? `, ${lag.stalls} stall${lag.stalls === 1 ? "" : "s"}` : ""}`
				: "Not measured",
		],
		["Agents", String(r.agents)],
		[
			"Tailscale",
			ts
				? [TAILSCALE_LABEL[ts.state] ?? ts.state, ts.version]
						.filter(Boolean)
						.join(" · ")
				: "Not checked",
		],
	];
	if (r.facts.certDays !== null)
		rows.push(["Certificate", certLabel(r.facts.certDays)]);
	for (const h of r.facts.harnesses)
		rows.push([h.label, h.version ?? "Version unknown"]);
	return rows;
}

export const passedLabel = (n: number) =>
	`${n} check${n === 1 ? "" : "s"} passed`;

export { useNow };

export function machineLine(m: MachineRow, now: number): string {
	const version = m.report?.version ?? m.version;
	const at = m.report?.checkedAt;
	return [
		version ? `Pulsar ${version}` : null,
		at ? `checked ${ago(at, now)}` : null,
	]
		.filter(Boolean)
		.join(" · ");
}

const PROGRESS =
	"inline-flex min-w-0 items-center gap-1.5 text-[var(--ds-text-2)] text-[length:var(--ds-text-secondary)] [&_svg]:size-[15px] [&_svg]:flex-none";

export function CheckStatus({ d }: { d: Diagnostics }) {
	const now = useNow();
	const checkedAt = d.machines.find((m) => m.self)?.report?.checkedAt;
	if (d.checking) {
		const left = d.machines.filter((m) => m.checking).length;
		const elapsed = Math.max(0, Math.round((now - d.startedAt) / 1000));
		return (
			<span className={`${PROGRESS} ds-num`} role="status">
				<LoaderCircleIcon className="ds-spin-anim" aria-hidden="true" />
				{left
					? `Checking ${left} machine${left === 1 ? "" : "s"}…`
					: "Checking…"}{" "}
				{elapsed} s
			</span>
		);
	}
	if (!checkedAt) return null;
	return (
		<span className={`${PROGRESS} ds-num`} data-testid="diag-checked">
			Checked {ago(checkedAt, now)}
		</span>
	);
}

/**
 * The second line of a machine's row: what is wrong, or its version and
 * when it was checked.
 */
export function RowLine({ m, now }: { m: MachineRow; now: number }) {
	const problem = rowProblem(m);
	return problem ? (
		<span className="diag-row-line line-clamp-2 [overflow-wrap:anywhere]">
			<Text text={problem} />
		</span>
	) : (
		<span className="diag-row-line ds-muted ds-num [overflow-wrap:anywhere]">
			{machineLine(m, now)}
		</span>
	);
}

export function DiagnosticsListStatus({
	list,
	inset = false,
}: {
	list: Diagnostics["list"];
	inset?: boolean;
}) {
	const pad = inset ? "mx-[16px] mt-4" : undefined;
	if (list.data) return null;
	if (list.isError)
		return (
			<ErrorState
				className={pad}
				what="load diagnostics"
				error={list.error}
				onRetry={() => list.refetch()}
			/>
		);
	return <LoadingRows rows={3} label="Finding machines" className={pad} />;
}

// A notice, not a request: neutral, so amber keeps its one meaning.
const NOTICE =
	"flex items-start gap-2 rounded-[var(--ds-radius-md)] bg-[var(--ds-surface-2)] px-3 py-2 text-[length:var(--ds-text-secondary)] text-[var(--ds-text-2)] [overflow-wrap:anywhere] [&_svg]:mt-0.5 [&_svg]:size-4 [&_svg]:flex-none";

export function Notice({
	className = "",
	label,
	children,
}: {
	className?: string;
	label?: string;
	children: ReactNode;
}) {
	return (
		<div className={`${NOTICE} ${className}`} role="note" aria-label={label}>
			<TriangleAlertIcon aria-hidden="true" />
			<span className="min-w-0 flex-1">{children}</span>
		</div>
	);
}

/**
 * One line for the whole fleet, however many machines are old. "Show" lists
 * those machines below; the banner itself does not grow.
 */
export function DiagnosticsSkew({
	d,
	older,
	setOlder,
	inset = false,
}: {
	d: Diagnostics;
	older: boolean;
	setOlder: (on: boolean) => void;
	inset?: boolean;
}) {
	const skew = olderText(d.machines.filter((m) => m.upgrade).length, d.newest);
	if (!skew) return null;
	return (
		<Notice
			className={`diag-skew${inset ? " mx-[16px] mt-4" : ""}`}
			label="Version skew"
		>
			<span className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1">
				<span className="min-w-0 flex-1 basis-40">{skew}</span>
				<button
					type="button"
					className="diag-skew-show ds-btn is-sm min-w-0"
					aria-pressed={older}
					aria-label={
						older ? "Show all machines" : "Show machines with an older Pulsar"
					}
					onClick={() => setOlder(!older)}
				>
					{older ? "Show all" : "Show"}
				</button>
			</span>
		</Notice>
	);
}

/** The machines to list, in groups, and the controls that pick them. */
export function useMachineList(d: Diagnostics) {
	const [shown, setShown] = useState<Shown>("all");
	const [olderAsked, setOlder] = useState(false);
	// Its button goes away with the last old machine.
	const older = olderAsked && d.machines.some((m) => m.upgrade);
	const [asked, setAsked] = useState<boolean | null>(null);
	const base = pickMachines(d.machines, { shown, older, term: "" });
	const filter = useListFilter(base, "Filter machines", (m) => m.name);
	// A new search must show its matches, also after the user closed Healthy.
	useEffect(() => setAsked(null), [filter.term]);
	const machines = pickMachines(base, { shown, older, term: filter.term });
	const groups = machineGroups(machines);
	const open = healthyOpen(asked, groups, !!filter.term);
	return {
		shown,
		setShown,
		older,
		setOlder,
		problems: d.machines.filter(hasProblem).length,
		checking: d.machines.filter((m) => m.checking).length,
		field: filter.field,
		machines,
		groups,
		healthyOpen: open,
		setHealthyOpen: setAsked,
		/** True when a filter, not the fleet, made the list empty. */
		narrowed: shown !== "all" || older || !!filter.term,
		reset: () => {
			setShown("all");
			setOlder(false);
			filter.clear();
		},
	};
}

export type MachineList = ReturnType<typeof useMachineList>;

export function DiagnosticsBar({
	d,
	l,
	inset = false,
}: {
	d: Diagnostics;
	l: MachineList;
	inset?: boolean;
}) {
	if (!d.machines.length) return null;
	return (
		<div
			className={`diag-bar flex min-w-0 flex-col gap-2${inset ? " mx-[16px] mt-4" : ""}`}
		>
			<div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
				<SegmentedControl<Shown>
					label="Machines shown"
					value={l.shown}
					onChange={l.setShown}
					options={[
						{ value: "all", label: "All machines", count: d.machines.length },
						{ value: "problems", label: "Problems only", count: l.problems },
					]}
				/>
				<CheckAgain d={d} />
			</div>
			{l.field}
		</div>
	);
}

export function CheckAgain({ d }: { d: Diagnostics }) {
	return (
		<button
			type="button"
			className="ds-btn is-sm min-w-0"
			data-testid="diag-check-again"
			disabled={d.checking}
			onClick={d.checkAgain}
		>
			Check again
		</button>
	);
}

/** The list is empty because of a filter: say which, and offer the way out. */
export function NoMatch({ l }: { l: MachineList }) {
	// No filter field: the "Problems only" choice alone left no machine.
	const onlyProblems = l.shown === "problems" && !l.older && !l.field;
	return (
		<EmptyState
			icon={onlyProblems && l.checking ? undefined : <CircleCheckIcon />}
			text={
				!onlyProblems
					? "No machine matches."
					: l.checking
						? `No problems found yet. Still checking ${plural(l.checking, "machine")}.`
						: "No machine has a problem."
			}
			action={{ label: "Show all machines", onClick: l.reset }}
		/>
	);
}

export function FleetSummary({ machines }: { machines: MachineRow[] }) {
	if (!machines.length) return null;
	const reported = machines.filter((m) => m.report);
	const checks = reported.flatMap((m) => m.report?.checks ?? []);
	return (
		<div className="diag-overview">
			<div>
				<strong>
					{reported.length} / {machines.length}
				</strong>
				Reporting
			</div>
			{(["bad", "note", "ok"] as const).map((level) => (
				<div key={level} className={`is-${level}`}>
					<strong>{checks.filter((c) => c.level === level).length}</strong>
					{{ bad: "Problems", note: "Notes", ok: "Passed" }[level]}
				</div>
			))}
		</div>
	);
}
