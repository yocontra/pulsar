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
	type MachineRow,
	plainCheck,
	spans,
	TAILSCALE_LABEL,
	uptime,
} from "./model.ts";
import "./diagnostics.css";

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

const STATUS_TONE: Partial<Record<Health, string>> = {
	ok: "ds-tone-ok",
	problems: "ds-tone-danger",
};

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
		<span
			className={`diag-status ${STATUS_TONE[tone] ?? ""}`}
			aria-hidden="true"
		>
			<Icon className={tone === "checking" ? "ds-spin-anim" : undefined} />
		</span>
	);
}

export function SelfBadge({ self }: { self: boolean }) {
	return self ? (
		<span className="ds-pill flex-none text-[length:var(--ds-text-caption)] font-medium">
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
				<Text text={plainCheck(c.text)} />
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

/** The fleet note is a count; each machine says how to upgrade itself. */
export function skewText(d: Diagnostics): string | null {
	const n = d.machines.filter((m) => m.upgrade).length;
	if (!n) return null;
	return `${n} machine${n === 1 ? " runs" : "s run"} an older Pulsar${d.newest ? ` (newest ${d.newest})` : ""}.`;
}

export function DiagnosticsListStatus({
	list,
	inset = false,
}: {
	list: Diagnostics["list"];
	inset?: boolean;
}) {
	const pad = inset ? "mx-4 mt-4" : undefined;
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
			<span className="min-w-0">{children}</span>
		</div>
	);
}

export function DiagnosticsSkew({
	d,
	inset = false,
}: {
	d: Diagnostics;
	inset?: boolean;
}) {
	const skew = skewText(d);
	if (!skew) return null;
	return (
		<Notice
			className={`diag-skew${inset ? " mx-4 mt-4" : ""}`}
			label="Version skew"
		>
			{skew}
		</Notice>
	);
}

export type Shown = "all" | "problems";

/** The machines to list, and the bar that picks them and checks again. */
export function useShown(d: Diagnostics) {
	const [shown, setShown] = useState<Shown>("all");
	const problems = d.machines.filter(hasProblem);
	return {
		shown,
		setShown,
		problems: problems.length,
		machines: shown === "problems" ? problems : d.machines,
	};
}

export function DiagnosticsBar({
	d,
	shown,
	setShown,
	problems,
	inset = false,
}: {
	d: Diagnostics;
	shown: Shown;
	setShown: (s: Shown) => void;
	problems: number;
	inset?: boolean;
}) {
	if (!d.machines.length) return null;
	return (
		<div
			className={`diag-bar flex min-w-0 flex-wrap items-center gap-2${inset ? " mx-4 mt-4" : ""}`}
		>
			<SegmentedControl<Shown>
				label="Machines shown"
				value={shown}
				onChange={setShown}
				options={[
					{ value: "all", label: "All machines", count: d.machines.length },
					{ value: "problems", label: "Problems only", count: problems },
				]}
			/>
			<span className="flex-1" />
			<CheckAgain d={d} />
		</div>
	);
}

export function CheckAgain({ d }: { d: Diagnostics }) {
	return (
		<button
			type="button"
			className="ds-btn is-sm flex-none"
			data-testid="diag-check-again"
			disabled={d.checking}
			onClick={d.checkAgain}
		>
			Check again
		</button>
	);
}

export function NoProblems({ onAll }: { onAll: () => void }) {
	return (
		<EmptyState
			icon={<CircleCheckIcon />}
			text="No machine has a problem."
			action={{ label: "Show all machines", onClick: onAll }}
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
