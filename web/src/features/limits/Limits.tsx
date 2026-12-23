import type { UsageReport } from "../../api/types.ts";
import { AgentAvatar, harnessName } from "../../ds/index.ts";
import { type Filters, filterRows } from "../../usage/model.ts";
import {
	asOfText,
	DEFAULT_SETTINGS,
	levelOf,
	planText,
	reachedText,
	resetText,
	sortLimits,
	usedText,
} from "./model.ts";
import "./limits.css";

export default function Limits({
	report,
	filters,
}: {
	report: UsageReport;
	filters: Filters;
}) {
	const limits = filterRows(report.limits ?? [], filters);
	const missing = ["claude", "antigravity"].filter(
		(h) =>
			!limits.some((l) => l.harness === h) &&
			(filters.harness === h ||
				filterRows(report.sessions, filters).some((r) => r.harness === h) ||
				filterRows(report.rows, filters).some((r) => r.harness === h)),
	);
	if (!limits.length && !missing.length) return null;
	const thresholds =
		report.limitSettings?.thresholds ?? DEFAULT_SETTINGS.thresholds;
	const names = new Map(report.machines.map((m) => [m.id, m.name]));
	const machines = new Set(limits.map((l) => l.machine));
	const sorted = sortLimits(limits);
	return (
		<section className="limits" aria-labelledby="limits-h">
			<h2
				className="usage-h2 m-0 mb-[var(--ds-space-2)] text-[length:var(--ds-text-caption)] font-[var(--ds-weight-semibold)] uppercase tracking-[var(--ds-tracking-kicker,0.06em)] text-[var(--ds-text-3)]"
				id="limits-h"
			>
				Limits
			</h2>
			<ul className="limits-list">
				{sorted.map((l) => {
					const pct = l.reached ? 100 : Math.round(l.usedPercent ?? 0);
					const level = levelOf(l, thresholds);
					const plan = planText(l.plan);
					const reset = [
						l.reached && !l.cached ? reachedText(l.at) : asOfText(l),
						resetText(l.resetsAt),
					]
						.filter(Boolean)
						.join(" · ");
					return (
						<li
							key={`${l.machine}\0${l.harness}\0${l.account}\0${l.window}`}
							className="limits-row"
							data-level={level}
							data-testid="limit-row"
						>
							<AgentAvatar harness={l.harness} size="xs" />
							<span className="limits-name">
								{harnessName(l.harness)} · {l.label}
								{plan && (
									<span className="text-muted-foreground"> ({plan})</span>
								)}
								{machines.size > 1 && (
									<span className="text-muted-foreground">
										{" "}
										on {names.get(l.machine) ?? "another machine"}
									</span>
								)}
							</span>
							<span
								className="limits-bar"
								role="meter"
								aria-label={`${harnessName(l.harness)} ${l.label.toLowerCase()} limit used`}
								aria-valuemin={0}
								aria-valuemax={100}
								aria-valuenow={pct}
							>
								<span style={{ width: `${pct}%` }} />
							</span>
							<span className="limits-used">{usedText(l)}</span>
							{reset && (
								<span className="[grid-area:reset] text-muted-foreground text-[length:var(--ds-text-caption)]">
									{reset}
								</span>
							)}
						</li>
					);
				})}
			</ul>
			{missing.map((h) => (
				<p
					key={h}
					className="limits-note mt-2 mb-0 text-muted-foreground text-[length:var(--ds-text-caption)]"
				>
					{h === "claude" ? (
						<>
							Claude Code limits are not available. Run{" "}
							<code>pulsar setup --claude-limits</code> on that machine, then
							restart Claude Code.
						</>
					) : (
						<>
							Antigravity limits are not available. Check{" "}
							<code>agy usage --json</code> on that machine.
						</>
					)}
				</p>
			))}
		</section>
	);
}
