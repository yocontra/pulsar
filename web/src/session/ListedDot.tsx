import { useSubagents } from "../data/index.ts";
import { AgentMark } from "../ds/index.ts";
import { agentColor } from "../lib/agent-color.ts";
import {
	type DotProps,
	pickColor,
	type SubagentColorScope,
} from "./subagent-colors.tsx";

export function ListedDot({
	agentId,
	scope,
	...p
}: DotProps & { agentId: string; scope: SubagentColorScope }) {
	const rows = useSubagents(agentId).data?.items;
	return (
		<AgentMark color={pickColor(p, scope, rows)} className={p.className} />
	);
}

export function ListedParticipant({
	address,
	className,
	label,
	scope,
	agentId,
}: {
	address: string;
	className: string;
	label: string;
	scope: SubagentColorScope;
	agentId: string;
}) {
	const rows = useSubagents(agentId).data?.items;
	const matches = rows?.filter(
		(row) =>
			row.parentId === agentId &&
			(row.id === address ||
				row.id === `${agentId}/sub:${address}` ||
				row.parentMessageRecipient === address ||
				row.codexTaskAddress === address ||
				row.piResumeSessionId === address),
	);
	const row = matches?.length === 1 ? matches[0] : undefined;
	return (
		<>
			<AgentMark
				color={
					row
						? agentColor(row)
						: pickColor({ name: label, knownOnly: true }, scope, rows)
				}
			/>
			<span
				className={className}
				title={row || address !== label ? address : undefined}
			>
				{row?.name ?? label}
			</span>
		</>
	);
}
