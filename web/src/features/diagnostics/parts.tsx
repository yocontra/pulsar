/**
 * Pieces both Diagnostics layouts share (desktop DiagnosticsView.tsx, phone
 * PhoneView.tsx): status icons, a check's text, detail and fix with its
 * command to copy, the machine facts, and when it was last checked. No
 * Konsta here: the desktop chunk loads this file.
 */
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
import { useEffect, useRef, useState } from "react";
import { ApiError } from "../../api/client.ts";
import type { DiagCheck, DiagLevel } from "../../api/types.ts";
import { useNow } from "../../data/clock.ts";
import { ago } from "../../ds/index.ts";
import { showToast } from "../../lib/store.ts";
import {
	certLabel,
	type Diagnostics,
	fixParts,
	GROUP_LABEL,
	type Health,
	type MachineRow,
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

/** The id of a machine's heading (the summary scrolls to it). */
export const machineAnchor = (m: MachineRow) =>
	`diag-m-${m.machineId.replace(/[^A-Za-z0-9_-]/g, "")}`;

/** Scroll a machine's section into view and move focus to its heading. */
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
	notes: "ds-tone-warn",
	problems: "ds-tone-danger",
};

/** A machine's overall state as an icon on a tinted disc. */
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
		<span className="ds-pill flex-none text-[11px] font-medium">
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
			className="diag-copy ds-btn-reset ds-focus-ring inline-flex flex-none items-center gap-1 min-h-[28px] px-2 rounded-md text-xs font-semibold text-[var(--ds-accent-text,var(--ds-text-2))] hover:bg-[var(--ds-surface-2)] [&_svg]:size-3.5"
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

/** Doctor's fix: its prose, and each command as a chip with a Copy button. */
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

/** A check's text, its group (when not under a group heading), and its fix. */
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

/** The machine's facts as label/value pairs. */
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

/** "N checks passed". */
export const passedLabel = (n: number) =>
	`${n} check${n === 1 ? "" : "s"} passed`;

/** The clock, ticking each second while shown. */
export { useNow };

/** "Pulsar 2.1.0 · checked 20s ago": the summary row's second line. */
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

/**
 * When this machine was last checked, or the progress while machines are
 * checked. Text only: the page checks again on its own (model.ts).
 */
const PROGRESS =
	"inline-flex items-center gap-1.5 text-[var(--ds-text-2)] text-[length:var(--ds-text-secondary)] whitespace-nowrap [&_svg]:size-[15px]";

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

/** The version skew notice (once, above the machines). */
export function skewText(d: Diagnostics): string | null {
	const behind = d.machines.filter((m) => m.upgrade);
	if (!behind.length) return null;
	return `Machines run different Pulsar versions (newest ${d.newest}). ${behind
		.map((m) => `Upgrade pulsar on ${m.name}.`)
		.join(" ")}`;
}

export function DiagnosticsListStatus({
	list,
	inset = false,
}: {
	list: Diagnostics["list"];
	inset?: boolean;
}) {
	const pad = inset ? " mx-4 mt-4" : "";
	return (
		<>
			{list.isError && !list.data && (
				<p className={`diag-error${pad}`} role="alert">
					{list.error instanceof ApiError
						? list.error.message
						: "Couldn't load diagnostics."}
				</p>
			)}
			{!list.data && !list.isError && (
				<p className={`ds-muted my-4${pad}`}>Finding machines…</p>
			)}
		</>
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
		<div
			className={`diag-skew ds-warn flex items-start gap-2 [overflow-wrap:anywhere] [&_svg]:flex-none [&_svg]:size-4 [&_svg]:mt-0.5${inset ? " mx-4 mt-4" : ""}`}
			role="note"
			aria-label="Version skew"
		>
			<TriangleAlertIcon aria-hidden="true" />
			<span>{skew}</span>
		</div>
	);
}
