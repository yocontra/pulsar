import { cx as cn } from "../../lib/cx.ts";
import {
	badgeCount,
	fullDate,
	heldFor,
	num,
	STATUS_LABEL,
	stateLabel,
} from "../../lib/format.ts";

export type { AgentState } from "../../../../src/http/wire.ts";

import type { AgentState } from "../../../../src/http/wire.ts";
export type Tone = AgentState | "failed" | "done";

export function StatusDot({
	state,
	live,
	label,
	className,
}: {
	state: Tone;
	live?: boolean;
	label?: string;
	className?: string;
}) {
	const a11y = label
		? { role: "img" as const, "aria-label": label }
		: { "aria-hidden": true as const };
	return (
		<svg
			viewBox="0 0 12 12"
			className={cn("ds-dot", `s-${state}`, live && "is-live", className)}
			{...a11y}
		>
			{label && <title>{label}</title>}
			{state === "unknown" && (
				<path
					d="M2 6h8"
					stroke="currentColor"
					strokeWidth="1.5"
					strokeDasharray="2 1"
				/>
			)}
			{state === "busy" && <circle cx="6" cy="6" r="4" fill="currentColor" />}
			{state === "idle" && (
				<circle
					cx="6"
					cy="6"
					r="3.6"
					fill="none"
					stroke="currentColor"
					strokeWidth="1.6"
				/>
			)}
			{state === "needs-you" && (
				<path
					d="M6 1.4 10.8 10H1.2z"
					fill="currentColor"
					stroke="currentColor"
					strokeWidth="0.8"
					strokeLinejoin="round"
				/>
			)}
			{state === "offline" && (
				<>
					<circle
						cx="6"
						cy="6"
						r="3.6"
						fill="none"
						stroke="currentColor"
						strokeWidth="1.4"
					/>
					<path d="M3.2 8.8 8.8 3.2" stroke="currentColor" strokeWidth="1.4" />
				</>
			)}
			{state === "failed" && (
				<path
					d="M3 3l6 6M9 3l-6 6"
					stroke="currentColor"
					strokeWidth="1.8"
					strokeLinecap="round"
				/>
			)}
			{state === "done" && (
				<path
					d="M2.5 6.4 5 8.8l4.5-5.3"
					fill="none"
					stroke="currentColor"
					strokeWidth="1.8"
					strokeLinecap="round"
					strokeLinejoin="round"
				/>
			)}
		</svg>
	);
}

export function StatusBadge({
	state,
	children,
	live,
	variant = "soft",
	className,
	title,
}: {
	state: Tone;
	children: React.ReactNode;
	live?: boolean;
	variant?: "soft" | "plain";
	className?: string;
	title?: string;
}) {
	return (
		<span
			title={title}
			className={cn(
				"ds-status",
				`s-${state}`,
				`ds-status--${variant}`,
				className,
			)}
		>
			<StatusDot state={state} live={live} />
			<span className="ds-status-text">{children}</span>
		</span>
	);
}

export function NeedsBadge({
	count,
	label,
	className,
}: {
	count: number;
	label?: string;
	className?: string;
}) {
	if (count <= 0) return null;
	return (
		<span className={cn("ds-needs-badge", className)} title={label}>
			<span aria-hidden={label ? true : undefined}>{badgeCount(count)}</span>
			{label && <span className="sr-only">{label}</span>}
		</span>
	);
}

export function CountBadge({
	count,
	className,
}: {
	count: number;
	className?: string;
}) {
	return (
		<span
			className={cn("ds-count", className)}
			title={count > 99 ? num(count) : undefined}
		>
			{badgeCount(count)}
		</span>
	);
}

export function AgentStatus({
	state,
	since: ts,
	needsReason,
	lastSession,
	now,
	variant = "plain",
	className,
	short = false,
}: {
	state: AgentState;
	since?: number;
	needsReason?: string;
	lastSession?: boolean;
	now?: number;
	variant?: "soft" | "plain";
	className?: string;
	short?: boolean;
}) {
	const words =
		state === "needs-you"
			? needsReason === "approval"
				? short
					? "Needs approval"
					: "Waiting for approval"
				: needsReason === "terminal"
					? short
						? "In the terminal"
						: "Waiting in the terminal"
					: "Needs you"
			: state === "idle"
				? lastSession
					? `${STATUS_LABEL.idle} · last session`
					: stateLabel(STATUS_LABEL.idle, ts, now)
				: STATUS_LABEL[state];
	return (
		<StatusBadge
			state={state}
			live={state === "busy"}
			variant={variant}
			className={className}
			title={
				state === "idle" && !lastSession && heldFor(ts, now) && ts
					? `Idle since ${fullDate(ts)}`
					: undefined
			}
		>
			{words}
		</StatusBadge>
	);
}
