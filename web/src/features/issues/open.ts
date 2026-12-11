import { tagValue } from "../../lib/format.ts";
import { navigate } from "../../lib/router.ts";
import { signal } from "../../lib/signals.ts";
import { can } from "../../lib/store.ts";

export const issueAsk = signal<string | null>(null);

export function issueOf(agent: { id: string; tags: string[] }): string | null {
	if (agent.id.includes("/sub:")) return null;
	const n = tagValue(agent.tags, "issue");
	return n && /^\d{1,7}$/.test(n) && can("issues") ? n : null;
}

export function showIssue(agentId: string) {
	navigate({ view: "agent", id: agentId });
	issueAsk.value = agentId;
}
