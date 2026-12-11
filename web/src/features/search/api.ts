import { parseQuery } from "../../../../src/search/text.ts";
import { request } from "../../api/client.ts";
import type {
	MessageHit,
	MessageSearchResponse,
	SavedSessionHit,
} from "../../api/types.ts";

export type { MessageHit, MessageSearchResponse };

export function searchable(q: string): boolean {
	return parseQuery(q) !== null;
}

export function queryWords(q: string): { terms: string[]; prefix: boolean } {
	const p = parseQuery(q);
	return p
		? { terms: p.terms, prefix: p.prefix }
		: { terms: [], prefix: false };
}

export function searchMessages(
	q: string,
	opts: {
		agent?: string;
		cursor?: string;
		saved?: boolean;
		signal?: AbortSignal;
	} = {},
): Promise<MessageSearchResponse> {
	const params = new URLSearchParams({ q });
	if (opts.saved) params.set("saved", "1");
	if (opts.agent) {
		params.set("agent", opts.agent);
		params.set("limit", "200");
	}
	if (opts.cursor) params.set("cursor", opts.cursor);
	return request<MessageSearchResponse>(`/search/messages?${params}`, {
		...(opts.signal ? { signal: opts.signal } : {}),
	});
}

export async function findSessionMessages(
	q: string,
	agent: string,
	signal: AbortSignal,
) {
	const hits = new Map<string, MessageHit>();
	const visited = new Set<string>();
	let cursor: string | undefined;
	let partial = false;
	do {
		signal.throwIfAborted();
		const page: MessageSearchResponse = await searchMessages(q, {
			agent,
			cursor,
			signal,
		});
		partial ||= !!page.partial;
		for (const hit of page.hits) {
			if (hit.agentId === agent) hits.set(hit.eventId, hit);
		}
		cursor = page.nextCursor;
		if (cursor && visited.has(cursor))
			throw new Error("Search returned a repeated cursor");
		if (cursor) visited.add(cursor);
	} while (cursor && hits.size < 200);
	return {
		hits: [...hits.values()].sort((a, b) => a.ts - b.ts).slice(-200),
		partial: partial || !!cursor,
	};
}

import type { SavedScope } from "./scopes.ts";

export type { SavedScope };

export async function savedSessions(
	q: string,
	scope: SavedScope,
	signal?: AbortSignal,
) {
	const res = await request<{ items: SavedSessionHit[] }>(
		`/sessions/saved?${new URLSearchParams({ q, scope })}`,
		{ signal },
	);
	return scope === "peers" ? res.items.filter((s) => !!s.machine) : res.items;
}
