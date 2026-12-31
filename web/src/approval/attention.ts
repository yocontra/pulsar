import type { Approval, AttentionItem } from "../api/types.ts";

const groups = {
	permission: "Permissions",
	plan: "Plans",
	question: "Questions",
	terminal: "In the terminal",
} as const;

export type AttentionType = keyof typeof groups;

export function attentionType(item: AttentionItem): AttentionType {
	if (item.kind === "terminal" || item.approval?.readOnly) return "terminal";
	const kind = item.approval?.prompt?.kind ?? item.approval?.kind;
	if (kind === "plan") return "plan";
	if (kind ? kind === "permission" : item.kind === "approval")
		return "permission";
	return "question";
}

export function attentionAction(item: AttentionItem) {
	return {
		permission: "Review permission",
		plan: "Review plan",
		question: "Answer",
		terminal: "View terminal",
	}[attentionType(item)];
}

export function attentionTarget(item: AttentionItem) {
	return item.approval?.agentId ?? item.agent.id;
}

export function groupAttention(items: readonly AttentionItem[]) {
	return Object.entries(groups)
		.map(([type, label]) => ({
			type: type as AttentionType,
			label,
			items: items.filter((i) => attentionType(i) === type),
		}))
		.filter((group) => group.items.length > 0);
}

export const answered = (state: Approval["state"]) =>
	state === "allowed" || state === "denied" || state === "answered-locally";

//@ verify
//@ declare-type Asked { requestId: string; state: string; expiresAt: number; readOnly: boolean|undefined }
//@ declare-type Candidate { kind: string; approval: Asked|undefined }
//@ type items Candidate[]
//@ type \result Candidate|undefined
//@ ensures \result !== undefined && \result.approval !== undefined ==> \result.approval.requestId !== excluding && \result.approval.state === "pending" && \result.approval.expiresAt > now && \result.approval.readOnly !== true
export function nextAttention(
	items: AttentionItem[],
	excluding: string,
	now: number,
) {
	return items.find(({ approval, kind }) =>
		approval
			? approval.requestId !== excluding &&
				approval.state === "pending" &&
				!approval.readOnly &&
				approval.expiresAt > now
			: kind === "asked",
	);
}
