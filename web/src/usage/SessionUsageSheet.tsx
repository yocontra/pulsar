import { useState } from "react";
import { ErrorState, LoadingRows } from "../ds/index.ts";
import { GroupedList } from "../mobile/ui/GroupedList.tsx";
import { NoteRow, ValueRow } from "../mobile/ui/rows.tsx";
import { SheetShell } from "../mobile/ui/SheetShell.tsx";
import { sessionCost, sessionUsageFacts } from "./AgentUsage.tsx";
import { useAgentUsage } from "./data.ts";
import { cacheRateLabel, modelName } from "./model.ts";
import "./usage-phone.css";

export default function SessionUsageSheet({
	agentId,
	onClose,
}: {
	agentId: string;
	onClose: () => void;
}) {
	const [open, setOpen] = useState(true);
	return (
		<SheetShell
			open={open}
			onClose={() => setOpen(false)}
			onClosed={onClose}
			title="Session usage"
			testId="session-usage-sheet"
			scrollBody
		>
			<div className="p-usage-session">
				<Body agentId={agentId} />
			</div>
		</SheetShell>
	);
}

const wrap = (text: string) => <span className="p-usage-model">{text}</span>;

function Body({ agentId }: { agentId: string }) {
	const q = useAgentUsage(agentId);
	const u = q.data;
	if (!u)
		return q.isError ? (
			<ErrorState
				what="load session usage"
				error={q.error}
				onRetry={() => q.refetch()}
			/>
		) : (
			<LoadingRows rows={4} label="Loading session usage" />
		);
	const { c, pct, total, providerTotal, period, costLabel, tokenParts } =
		sessionUsageFacts(u, true);
	const rate = cacheRateLabel(u.tokens);
	return (
		<>
			<GroupedList label="Session cost">
				<ValueRow title={wrap(costLabel)} sub={period || undefined} />
				{c && (
					<ValueRow
						title="Context"
						sub={`${c.used.toLocaleString()}${c.window ? ` of ${c.window.toLocaleString()}` : ""} tokens`}
						after={pct !== null ? `${pct}% used` : undefined}
					/>
				)}
			</GroupedList>
			<GroupedList title="Tokens" label="Session tokens">
				{u.tokens.records > 0 ? (
					<>
						<ValueRow
							title="All tokens"
							sub={rate !== "—" ? `${rate} cached` : undefined}
							after={<span className="ds-num">{total.toLocaleString()}</span>}
						/>
						{tokenParts.map(([name, n, color]) => (
							<ValueRow
								key={name}
								icon={
									<span
										className="block size-2.5 rounded-full"
										style={{ background: color }}
										aria-hidden="true"
									/>
								}
								title={name}
								after={<span className="ds-num">{n.toLocaleString()}</span>}
							/>
						))}
					</>
				) : (
					<NoteRow>No token counts reported for this session.</NoteRow>
				)}
			</GroupedList>
			{!!u.byModel?.length && (
				<GroupedList
					title="By model"
					footer={[
						u.pricedSubtotal !== undefined &&
							"The subtotal includes only models with a price.",
						providerTotal
							? "The provider supplies one cost for the session."
							: "Estimates use API prices and include recorded subagent usage.",
					]
						.filter(Boolean)
						.join(" ")}
				>
					{u.byModel.map((row) => (
						<ValueRow
							key={row.model}
							title={wrap(modelName(row.model))}
							sub={
								`${row.records.toLocaleString()} ${row.records === 1 ? "response" : "responses"}` +
								(row.totalTokens !== undefined
									? ` · ${row.totalTokens.toLocaleString()} tokens`
									: "")
							}
							after={
								<span className="ds-num">
									{row.cost === null ? "No price" : sessionCost(row.cost)}
								</span>
							}
						/>
					))}
				</GroupedList>
			)}
		</>
	);
}
