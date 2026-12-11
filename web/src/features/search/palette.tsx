/**
 * Cmd-K's "In messages" group: transcript messages that match the query,
 * across the pool. Choosing one opens its session at that message, with the
 * find bar prefilled.
 */
import { AgentAvatar } from "../../ds/index.ts";
import { ago } from "../../lib/format.ts";
import type { PaletteResult, PaletteSearch } from "../../lib/registry.tsx";
import { navigate } from "../../lib/router.ts";
import { can } from "../../lib/store.ts";
import {
	type SavedScope,
	savedSessions,
	searchable,
	searchMessages,
} from "./api.ts";
import { Snippet } from "./Snippet.tsx";
import { openHit } from "./state.ts";
import "./search.css";

export async function messageResults(
	q: string,
	signal: AbortSignal,
	saved = false,
	cursor?: string,
): Promise<Exclude<PaletteSearch, PaletteResult[]>> {
	if (!can("search") || !searchable(q)) return { items: [] };
	const res = await searchMessages(q, { signal, saved, cursor });
	const rows = new Map(res.agents.map((a) => [a.id, a]));
	const items = res.hits.map((hit) => {
		const a = rows.get(hit.agentId);
		return {
			key: `${hit.agentId}#${hit.eventId}`,
			label: a?.conversationTitle ?? a?.name ?? hit.agentId,
			sub: <Snippet hit={hit} />,
			...(a ? { icon: <AgentAvatar harness={a.harness} size="sm" /> } : {}),
			trail: (
				<time
					className="tabular-nums whitespace-nowrap"
					dateTime={new Date(hit.ts).toISOString()}
				>
					{ago(hit.ts)}
				</time>
			),
			run: () => openHit(hit, q),
		};
	});
	return {
		items,
		limited: res.savedLimited,
		nextCursor: res.nextCursor,
		savedCoverage: res.savedCoverage,
		missing: res.partial
			? (res.missing ?? ["one or more machines"])
			: undefined,
	};
}

export async function savedResults(
	q: string,
	scope: SavedScope,
	signal: AbortSignal,
): Promise<PaletteResult[]> {
	return (await savedSessions(q, scope, signal)).map((s) => ({
		key: s.id,
		label: s.name,
		sub: [s.machine, s.project ?? s.harness].filter(Boolean).join(" · "),
		icon: <AgentAvatar harness={s.harness} size="sm" />,
		trail: ago(s.lastSeen),
		run: () => navigate({ view: "agent", id: s.id }),
	}));
}
