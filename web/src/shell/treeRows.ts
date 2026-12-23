import type {
	AgentRow,
	AttentionItem,
	SubagentCounts,
	SubagentRow,
	TreeNode,
} from "../api/types.ts";
import { openAttention } from "../approval/focus.ts";
import { computed, signal } from "../base/signals.ts";
import { num, rollupOf } from "../lib/format.ts";
import { navigate } from "../lib/router.ts";
import {
	agentNode,
	branches,
	expanded,
	filter,
	findAgent,
	loadMore,
	nodes,
	type Pin,
	pins,
	setExpanded,
	treeVersion,
} from "../lib/store.ts";
import {
	orderSubagents,
	showInactive,
	subagentsLabel,
	subLists,
	subOpen,
	subVersion,
	toggleSubagents,
	visibleSubagents,
} from "../lib/subagents.ts";

export type Row =
	| {
			t: "section";
			key: string;
			label: string;
			count?: number;
			more?: () => void;
	  }
	| { t: "attn"; key: string; item: AttentionItem }
	| { t: "recent"; key: string; agent: AgentRow }
	| { t: "pin"; key: string; pin: Pin }
	| { t: "node"; key: string; id: string; depth: number; needsBadge: number }
	| { t: "offline"; key: string; count: number; open: boolean }
	| {
			t: "more";
			key: string;
			branch: string;
			depth: number;
			remaining: number;
			loading: boolean;
	  }
	| { t: "loading"; key: string; depth: number; i?: number }
	| {
			t: "subs";
			key: string;
			agentId: string;
			counts: SubagentCounts;
			label: string;
			open: boolean;
			depth: number;
	  }
	| { t: "sub"; key: string; sub: SubagentRow; depth: number };

export const OFFLINE = "!offline";

function isOffline(n: TreeNode) {
	return (
		n.kind === "machine" &&
		rollupOf(n).agents > 0 &&
		rollupOf(n).offline === rollupOf(n).agents
	);
}

function walk(rows: Row[], branchId: string, depth: number) {
	const b = branches.get(branchId);
	if (!b) return;
	let ids = b.ids;
	let offline: string[] = [];
	if (branchId === "") {
		let i = ids.length;
		while (i > 0 && isOffline(nodes.get(ids[i - 1]!)!)) i--;
		if (ids.length - i >= 2) {
			offline = ids.slice(i);
			ids = ids.slice(0, i);
		}
	}
	const emit = (list: string[], d: number) => {
		for (const id of list) {
			const n = nodes.get(id);
			if (!n) continue;
			const open = n.kind !== "agent" && expanded.value.has(id);
			const children = open ? branches.get(id) : undefined;
			let needsBadge = rollupOf(n).needsYou;
			if (needsBadge && children) {
				for (const childId of children.ids) {
					const child = nodes.get(childId);
					if (child)
						needsBadge -= child.agent
							? Number(child.agent.state === "needs-you")
							: rollupOf(child).needsYou;
				}
			}
			rows.push({
				t: "node",
				key: id,
				id,
				depth: d,
				needsBadge: Math.max(0, needsBadge),
			});
			if (n.kind === "agent" && !mobileWalk) subagentRows(rows, n, d);
			if (open) {
				if (!children || (children.loading && children.ids.length === 0))
					for (let i = 0; i < (mobileWalk ? 1 : 3); i++)
						rows.push({
							t: "loading",
							key: `${id}~loading${i ? `-${i}` : ""}`,
							depth: d + 1,
							i,
						});
				else walk(rows, id, d + 1);
			}
		}
	};
	emit(ids, depth);
	if (b.nextCursor || (b.loading && branchId === "" && b.ids.length > 0))
		rows.push({
			t: "more",
			key: `${branchId}~more`,
			branch: branchId,
			depth,
			remaining: b.total - b.ids.length,
			loading: b.loading,
		});
	if (offline.length) {
		const open = expanded.value.has(OFFLINE);
		rows.push({ t: "offline", key: OFFLINE, count: offline.length, open });
		if (open) emit(offline, depth + 1);
	}
}

function subagentRows(rows: Row[], n: TreeNode, depth: number) {
	const a = n.agent;
	const counts = a?.subagents;
	if (!a || !counts) return;
	const show = showInactive.value;
	const label = subagentsLabel(counts, show);
	if (!label) return;
	const open = subOpen.value.has(a.id);
	rows.push({
		t: "subs",
		key: `${n.id}~subs`,
		agentId: a.id,
		counts,
		label,
		open,
		depth: depth + 1,
	});
	if (!open) return;
	const list = subLists.get(a.id);
	if (!list) {
		rows.push({ t: "loading", key: `${n.id}~subs-loading`, depth: depth + 1 });
		return;
	}
	for (const { sub, level } of orderSubagents(visibleSubagents(list, show)))
		rows.push({
			t: "sub",
			key: `sub-${sub.id}`,
			sub,
			depth: depth + 1 + level,
		});
}

export const TOP_SKELETON_ROWS = 12;
let mobileWalk = false;

export function buildRows(mobile: boolean): Row[] {
	mobileWalk = mobile;
	if (treeVersion.value < 0 || subVersion.value < 0) return [];
	const rows: Row[] = [];
	if (pins.value.length) {
		rows.push({ t: "section", key: "s-pinned", label: "Pinned" });
		for (const p of pins.value)
			rows.push({ t: "pin", key: `pin-${p.id}`, pin: p });
	}
	const top = branches.get("");
	rows.push({
		t: "section",
		key: "s-all",
		label: "All machines",
		count: top?.total,
	});
	if (!top || (top.loading && top.ids.length === 0))
		for (let i = 0; i < (mobile ? 1 : TOP_SKELETON_ROWS); i++)
			rows.push({
				t: "loading",
				key: `top~loading${i ? `-${i}` : ""}`,
				depth: 0,
				i,
			});
	else walk(rows, "", 0);
	return rows;
}

export const focusKey = signal<string | null>(null);

/** The agent whose tree row must be shown; null when there is none. */
export const revealWant = signal<string | null>(null);

/** Ask the sidebar tree to open the branch of this agent and show its row. */
export function revealAgent(agentId: string) {
	revealWant.value = agentId.split("/sub:")[0] || null;
}

const branchReady = (id: string) => {
	const b = branches.get(id);
	return b && !(b.loading && b.ids.length === 0) ? b : null;
};

/**
 * One step of a reveal: opens the next closed ancestor of the agent.
 * Returns the row key when the row is in the tree, "wait" while data loads,
 * and "stop" when the tree cannot show the agent (a filter is on, or the
 * agent is not on a loaded page).
 */
export function revealStep(agentId: string): string | "wait" | "stop" {
	if (filter.peek()) return "stop";
	const known = agentNode(agentId);
	const a = known?.agent ?? findAgent(agentId);
	if (!a) return "wait";
	const top = branchReady("");
	if (!top) return "wait";
	const kids = (ids: string[]) =>
		ids.map((id) => nodes.get(id)).filter((n): n is TreeNode => !!n);
	const machine = kids(top.ids).find(
		(n) => n.kind === "machine" && n.machineId === a.machineId,
	);
	if (!machine) return "stop";
	const open = (id: string) => {
		if (!expanded.peek().has(id)) setExpanded(id, true);
	};
	if (isOffline(machine)) open(OFFLINE);
	let parent = machine;
	for (let depth = 0; depth < 3; depth++) {
		open(parent.id);
		const branch = branchReady(parent.id);
		if (!branch) return "wait";
		const children = kids(branch.ids);
		const hit = children.find((n) => n.agent?.id === agentId);
		if (hit) return hit.id;
		const next = children.find(
			(n) => n.kind === "project" && n.project === (a.project ?? null),
		);
		if (!next) return "stop";
		parent = next;
	}
	return "stop";
}
export const desktopRows = computed(() => buildRows(false));
export const mobileRows = computed(() => buildRows(true));

export function nodeLabel(n: TreeNode, open: boolean) {
	const r = rollupOf(n);
	const parts = [n.label, n.kind, `${num(r.agents)} agents`];
	if (r.needsYou) parts.push(`${r.needsYou} need you`);
	if (r.busy) parts.push(`${r.busy} busy`);
	if (n.reason) parts.push(n.reason);
	if (n.kind !== "agent") parts.push(open ? "expanded" : "collapsed");
	return parts.join(", ");
}

export function openNode(n: TreeNode) {
	if (n.kind === "agent" && n.agent)
		navigate({ view: "agent", id: n.agent.id });
	else navigate({ view: "node", id: n.id });
}

export function openRow(row: Row) {
	switch (row.t) {
		case "attn":
			void openAttention(row.item);
			break;
		case "recent":
			navigate({ view: "agent", id: row.agent.id });
			break;
		case "pin":
			if (row.pin.agentId) navigate({ view: "agent", id: row.pin.agentId });
			else navigate({ view: "node", id: row.pin.id });
			break;
		case "node": {
			const n = nodes.get(row.id);
			if (n) openNode(n);
			break;
		}
		case "offline":
			setExpanded(OFFLINE, !row.open);
			break;
		case "subs":
			toggleSubagents(row.agentId);
			break;
		case "sub":
			navigate({ view: "subagent", id: row.sub.id });
			break;
		case "more":
			void loadMore(row.branch);
			break;
		case "section":
			row.more?.();
			break;
	}
}

export const noMatch = (rows: Row[], text: string) =>
	!!text &&
	!rows.some(
		(r) =>
			r.t === "node" ||
			r.t === "loading" ||
			r.t === "more" ||
			r.t === "offline",
	);
