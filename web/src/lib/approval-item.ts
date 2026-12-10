import type { AgentRow, AttentionItem } from "../api/types.ts";

/** How long an ended approval keeps its card (showing the outcome). */
export const OUTCOME_MS = 60_000;

export interface EndedApprovalRecord {
	at: number;
	approval: NonNullable<AttentionItem["approval"]>;
}

/**
 * Picks the pending approval/HITL item for `agentId`, or the latest ended
 * approval within `OUTCOME_MS`.
 */
export function selectApprovalItem(
	agentId: string,
	attention: AttentionItem[],
	seen: Iterable<EndedApprovalRecord>,
	now: number,
	findAgent: (id: string) => AgentRow | null = () => null,
): AttentionItem | undefined {
	const pending = attention.find(
		(a) => a.approval?.agentId === agentId || a.hitl?.agentId === agentId,
	);
	if (pending) return pending;
	let ended: EndedApprovalRecord | undefined;
	for (const s of seen)
		if (
			s.approval.agentId === agentId &&
			s.approval.state !== "pending" &&
			now - s.at < OUTCOME_MS &&
			(!ended || s.at > ended.at)
		)
			ended = s;
	if (!ended) return undefined;
	const agent = findAgent(agentId);
	if (!agent) return undefined;
	return {
		id: `ended:${ended.approval.requestId}`,
		kind: "approval",
		agent,
		title: ended.approval.outcome ?? "Approval",
		createdAt: ended.approval.createdAt,
		approval: ended.approval,
	};
}
