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

type AttentionCandidate = {
	kind: string;
	approval?: {
		requestId: string;
		state: string;
		expiresAt: number;
		readOnly?: true;
	};
};

export function nextAttention(
	items: AttentionItem[],
	excluding: string,
	now: number,
): AttentionItem | undefined;

// The selector reads only these fields and returns the original item.
//@ verify
//@ ensures \result !== undefined && \result.approval !== undefined ==> \result.approval.requestId !== excluding && \result.approval.state === "pending" && \result.approval.expiresAt > now && \result.approval.readOnly !== true
export function nextAttention(
	items: AttentionCandidate[],
	excluding: string,
	now: number,
): AttentionCandidate | undefined {
	for (const item of items) {
		const approval = item.approval;
		const kind = item.kind;
		if (approval === undefined) {
			if (kind === "asked") return item;
		} else if (
			approval.requestId !== excluding &&
			approval.state === "pending" &&
			approval.readOnly !== true &&
			approval.expiresAt > now
		) {
			return item;
		}
	}
	return undefined;
}
