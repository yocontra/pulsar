import type {
	SubagentCounts,
	SubagentRow,
	SubagentState,
} from "../api/types.ts";
import { signal } from "../base/signals.ts";
import { readStorage, writeStorage } from "../base/storage.ts";
import { nameKey } from "./agent-color.ts";
import { heldFor, plural, stateLabel } from "./format.ts";

const SHOW_KEY = "pulsar.showFinishedSubagents";

export const showInactive = signal<boolean>(readStorage(SHOW_KEY) === "1");

export function setShowInactive(on: boolean) {
	writeStorage(SHOW_KEY, on ? "1" : null);
	showInactive.value = on;
}

if (typeof addEventListener === "function")
	addEventListener("storage", (e: Event) => {
		const key = (e as Event & { key?: string | null }).key;
		if (key === SHOW_KEY || key === null)
			showInactive.value = readStorage(SHOW_KEY) === "1";
	});

export function visibleSubagents(
	rows: SubagentRow[],
	show: boolean,
): SubagentRow[] {
	return show ? rows : rows.filter((r) => r.state === "running" || r.needsYou);
}

export function subagentsLabel(
	counts: SubagentCounts | undefined,
	show: boolean,
): string | null {
	if (!counts || counts.total <= 0) return null;
	const { total, running } = counts;
	if (show)
		return `${plural(total, "subagent")}${running ? ` · ${running} running` : ""}`;
	if (counts.waiting)
		return [
			running ? plural(running, "running subagent") : null,
			`${counts.waiting} waiting on you`,
		]
			.filter(Boolean)
			.join(" · ");
	return running > 0 ? plural(running, "running subagent") : null;
}

export const subOpen = signal<ReadonlySet<string>>(new Set());

export const subLists = new Map<string, SubagentRow[]>();

export const subVersion = signal(0);

export function setSubagentsOpen(agentId: string, open: boolean) {
	const next = new Set(subOpen.value);
	if (open) next.add(agentId);
	else next.delete(agentId);
	subOpen.value = next;
}

export const toggleSubagents = (agentId: string) =>
	setSubagentsOpen(agentId, !subOpen.value.has(agentId));

export function putSubagents(agentId: string, rows: SubagentRow[]) {
	subLists.set(agentId, rows);
	subVersion.value++;
}

export function orderSubagents(
	rows: SubagentRow[],
): Array<{ sub: SubagentRow; level: number }> {
	const rank = (r: SubagentRow) => (r.state === "running" ? 0 : 1);
	const sorted = [...rows].sort(
		(a, b) => rank(a) - rank(b) || b.startedAt - a.startedAt,
	);
	const ids = new Set(rows.map((r) => r.id));
	const kids = new Map<string, SubagentRow[]>();
	const top: SubagentRow[] = [];
	for (const r of sorted) {
		if (r.parentSubId && ids.has(r.parentSubId)) {
			const list = kids.get(r.parentSubId) ?? [];
			list.push(r);
			kids.set(r.parentSubId, list);
		} else top.push(r);
	}
	const out: Array<{ sub: SubagentRow; level: number }> = [];
	const seen = new Set<string>();
	const add = (r: SubagentRow, level: number) => {
		if (seen.has(r.id)) return;
		seen.add(r.id);
		out.push({ sub: r, level });
		for (const k of kids.get(r.id) ?? []) add(k, Math.min(level + 1, 3));
	};
	// Two rows can name each other as parent: neither is on top.
	for (const r of [...top, ...sorted]) add(r, 0);
	return out;
}

export function subagentRole(sub: SubagentRow): string | null {
	const role = sub.agentType?.trim();
	return role && nameKey(role) !== nameKey(sub.name) ? role : null;
}

export const STATE_WORD: Record<SubagentState, string> = {
	running: "Running",
	idle: "Idle",
	done: "Done",
	unknown: "Unknown",
};

export function subagentStateWord(sub: SubagentRow): string {
	return sub.needsYou ? "Needs you" : STATE_WORD[sub.state];
}

export function subagentStateText(sub: SubagentRow, now?: number): string {
	if (sub.needsYou || sub.state === "running" || sub.state === "unknown")
		return subagentStateWord(sub);
	const at = sub.finishedAt ?? sub.updatedAt;
	if (sub.state !== "done") return stateLabel(STATE_WORD[sub.state], at, now);
	const held = heldFor(at, now);
	return held ? `Finished ${held} ago` : "Finished just now";
}

export function messagesViaParent(sub: SubagentRow): boolean {
	return (
		sub.messaging?.mode === "parent" ||
		(sub.messaging?.mode === "direct" && sub.state === "done")
	);
}
