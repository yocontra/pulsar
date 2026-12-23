import { signal } from "../../base/signals.ts";
import { navigate } from "../../lib/router.ts";
import type { MessageHit } from "./api.ts";

export interface FindState {
	agentId: string;
	q: string;
	hit: MessageHit | null;
	opener?: HTMLElement;
	seq: number;
}

export const find = signal<FindState | null>(null);

let seq = 0;

export function openFind(
	agentId: string,
	q = "",
	hit: MessageHit | null = null,
	opener?: HTMLElement | null,
) {
	find.value = { agentId, q, hit, opener: opener ?? undefined, seq: ++seq };
}

export function closeFind() {
	find.value = null;
}

export function openHit(hit: MessageHit, q: string) {
	navigate({ view: "agent", id: hit.agentId });
	openFind(hit.agentId, q, hit);
}
