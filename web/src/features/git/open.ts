import { signal } from "../../base/signals.ts";

export const gitAsk = signal<string | null>(null);

export const gitOffered = signal<ReadonlyMap<string, boolean>>(new Map());

export function showGit(agentId: string) {
	gitAsk.value = agentId;
}

export function offerGit(agentId: string, enabled: boolean | undefined) {
	const cur = gitOffered.peek();
	if (cur.get(agentId) === enabled) return;
	const next = new Map(cur);
	if (enabled === undefined) next.delete(agentId);
	else next.set(agentId, enabled);
	gitOffered.value = next;
}
