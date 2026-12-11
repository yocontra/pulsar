import type { AgentRow, AttentionItem, TreeNode } from "../api/types.ts";
import { openAttention } from "../approval/focus.ts";
import { navigate } from "../lib/router.ts";
import { can, pins } from "../lib/store.ts";

export const isPinned = (id: string) => pins.value.some((p) => p.id === id);

export function openNeeds(item: AttentionItem) {
	void openAttention(item);
}

export function messageGroup(n: TreeNode) {
	navigate({ view: "node", id: n.id });
}

export const canStop = (a: AgentRow) =>
	can("stop") && a.canStop && a.state !== "offline";
