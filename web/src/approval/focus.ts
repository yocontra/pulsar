import type { AttentionItem } from "../api/types.ts";
import { signal } from "../base/signals.ts";
import type { Route } from "../lib/hash.ts";
import { attentionTarget } from "./attention.ts";

export const promptFocus = signal<{
	agentId: string;
	route: Route;
	handled: boolean;
} | null>(null);

export const promptOnScreen = signal<string | null>(null);

export function focusPrompt(agentId: string, route: Route) {
	promptFocus.value = { agentId, route, handled: false };
}

export async function openPrompt(agentId: string, replace = false) {
	const { navigate, route } = await import("../lib/router.ts");
	const r = route.peek();
	if (!(r.view === "approval" && r.id === agentId))
		navigate({ view: "approval", id: agentId }, { replace });
	focusPrompt(agentId, route.peek());
}

export async function openAttention(item: AttentionItem, replace = false) {
	const id = attentionTarget(item);
	if (item.approval || item.kind === "approval") await openPrompt(id, replace);
	else {
		const { navigate } = await import("../lib/router.ts");
		navigate({ view: "agent", id }, { replace });
	}
}
