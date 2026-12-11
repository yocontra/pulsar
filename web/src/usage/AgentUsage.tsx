/**
 * One agent's usage in its session header: the context bar when the
 * harness reports a window ("Context: 42% used"), and the session's cost
 * (an API estimate) or its tokens when the model has no price.
 */
import { Popover } from "radix-ui";
import { useAgentUsage } from "./data.ts";
import {
	compact,
	costSourcesLabel,
	modelName,
	money,
	processed,
	tokenSourcesLabel,
} from "./model.ts";
import "./usage.css";

function sessionCost(amount: number) {
	return amount >= 1000
		? amount.toLocaleString("en-US", { style: "currency", currency: "USD" })
		: money(amount);
}

export default function AgentUsage({
	agentId,
	expanded = false,
}: {
	agentId: string;
	expanded?: boolean;
}) {
	const q = useAgentUsage(agentId);
	const u = q.data;
	if (!u)
		return expanded ? (
			<p role="status">
				{q.isError ? "Session usage unavailable." : "Loading session usage…"}
			</p>
		) : null;
	const c = u.context;
	const pct = c?.window
		? Math.min(100, Math.round((c.used / c.window) * 100))
		: null;
	const total = processed(u.tokens);
	const tokenSources = u.tokenSources ?? [
		u.tokens.records > 0 ? "reported" : "unavailable",
	];
	const costSources = u.costSources ?? [
		u.cost === null ? "unavailable" : "estimated",
	];
	const sourceLabel = u.providerEstimate
		? "Provider estimate"
		: costSourcesLabel(costSources);
	const hasModelTokens = u.byModel?.some(
		(row) => row.totalTokens !== undefined,
	);
	const providerTotal = u.providerEstimate || costSources.includes("reported");
	const label =
		u.cost === null && u.tokens.records > 0
			? `${compact(total)} ${tokenSourcesLabel(tokenSources)} · ${sourceLabel}`
			: sourceLabel;
	const dates = new Intl.DateTimeFormat(undefined, {
		month: "short",
		day: "numeric",
		year: "numeric",
	});
	const period =
		u.period && dates.formatRange(u.period.firstHour, u.period.lastHour);
	const scopeLabel =
		!expanded && u.byModel?.length && label === "API estimate"
			? u.period &&
				dates.format(u.period.firstHour) !== dates.format(u.period.lastHour)
				? `API estimate · ${period}`
				: "Session API estimate"
			: label;
	const costLabel =
		u.pricedSubtotal !== undefined
			? `${sessionCost(u.pricedSubtotal)} · Partial API estimate`
			: u.cost === null
				? label
				: `${sessionCost(u.cost)} · ${scopeLabel}`;
	const breakdown = (
		<>
			{period && <p>{period}</p>}
			{!!u.byModel?.length && (
				<table>
					<thead>
						<tr>
							<th>Model</th>
							<th>Responses</th>
							{hasModelTokens && <th>Tokens</th>}
							<th>Estimate</th>
						</tr>
					</thead>
					<tbody>
						{u.byModel?.map((row) => (
							<tr key={row.model}>
								<td>{modelName(row.model)}</td>
								<td>{row.records.toLocaleString()}</td>
								{hasModelTokens && (
									<td>{row.totalTokens?.toLocaleString() ?? "—"}</td>
								)}
								<td>
									{row.cost === null ? "Unpriced" : sessionCost(row.cost)}
								</td>
							</tr>
						))}
					</tbody>
				</table>
			)}
			{u.pricedSubtotal !== undefined && (
				<p>The subtotal includes only models with a price.</p>
			)}
			{!!u.byModel?.length &&
				(providerTotal ? (
					<p>The provider supplies one cost for the session.</p>
				) : (
					<p>Includes recorded subagent usage. Estimates use API rates.</p>
				))}
		</>
	);
	return (
		<>
			<span
				className="usage-agent ds-num inline-flex items-center gap-2 whitespace-nowrap text-[length:var(--ds-text-caption)] text-[var(--ds-text-3)]"
				data-high={pct !== null && pct >= 80}
			>
				{pct !== null && c?.window && (
					<span
						className="inline-flex items-center gap-1"
						title={`${c.used.toLocaleString()} of ${c.window.toLocaleString()} tokens`}
					>
						<span>Context: {pct}% used</span>
						<span
							className="usage-bar block h-[3px] w-12 rounded-[2px] bg-[var(--ds-surface-2)]"
							role="meter"
							aria-label="Context used"
							aria-valuemin={0}
							aria-valuemax={100}
							aria-valuenow={pct}
						>
							<span
								className="block h-full rounded-[2px]"
								style={{ width: `${pct}%` }}
							/>
						</span>
					</span>
				)}
				{expanded ? (
					<strong>{costLabel}</strong>
				) : u.byModel?.length ? (
					<Popover.Root>
						<Popover.Trigger asChild>
							<button
								type="button"
								className="text-inherit font-inherit cursor-pointer underline decoration-dotted underline-offset-[3px]"
								title="Session usage by model"
							>
								{costLabel}
							</button>
						</Popover.Trigger>
						<Popover.Portal>
							<Popover.Content
								className="usage-cost-detail usage-cost-breakdown z-[1000] max-w-[min(95vw,32rem)] max-h-[var(--radix-popover-content-available-height)] overflow-auto rounded-[var(--ds-radius-md)] border border-[var(--ds-border)] bg-[var(--ds-surface)] p-3 text-[var(--ds-text)] shadow-[var(--ds-shadow-md)]"
								sideOffset={6}
								collisionPadding={8}
								aria-label="Session usage by model"
							>
								<strong>Session usage by model</strong>
								{breakdown}
							</Popover.Content>
						</Popover.Portal>
					</Popover.Root>
				) : (
					<span>{costLabel}</span>
				)}
			</span>
			{expanded && breakdown}
		</>
	);
}
