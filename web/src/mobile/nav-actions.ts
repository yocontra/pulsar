import type { AgentRow, AttentionItem, TreeNode } from "../api/types.ts";
import { openAttention } from "../approval/focus.ts";
import { navigate } from "../lib/router.ts";
import { can, pins } from "../lib/store.ts";

/** Works by ID: the row of a pin can be gone from the tree. */
export const unpin = (id: string) => {
	pins.value = pins.value.filter((p) => p.id !== id);
};

export const isPinned = (id: string) => pins.value.some((p) => p.id === id);

export function openNeeds(item: AttentionItem) {
	void openAttention(item);
}

export function messageGroup(n: TreeNode) {
	navigate({ view: "node", id: n.id });
}

export const canStop = (a: AgentRow) =>
	can("stop") && a.canStop && a.state !== "offline";
