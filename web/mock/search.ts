import type * as W from "../../src/http/wire.ts";
import { redactSecrets } from "../../src/search/redact.ts";
import {
	parseQuery,
	type Query,
	score,
	snippet,
	words,
} from "../../src/search/text.ts";
import {
	AGENT_HITS,
	MAX_HITS,
	pick,
} from "../../src/service/message-search.ts";
import type { TranscriptEvent } from "../../src/transcripts/types.ts";
import type { MockAgent } from "./data.ts";
import { subagentById, subagentTranscript } from "./subagents.ts";
import { logFor } from "./transcript.ts";

const NEWEST_PAGE = 150;
const PER_AGENT = 5;
interface Indexed {
	role: W.MessageHit["role"];
	text: string;
	words: Set<string>;
}
const cache = new WeakMap<TranscriptEvent, Indexed | null>();

function indexed(e: TranscriptEvent): Indexed | null {
	const hit = cache.get(e);
	if (hit !== undefined) return hit;
	const picked = e.sidechain ? null : pick(e);
	const text = picked ? redactSecrets(picked.text).trim() : "";
	const out =
		picked && text
			? { role: picked.role, text, words: new Set(words(text)) }
			: null;
	cache.set(e, out);
	return out;
}

const hasAll = (query: Query, ws: Set<string>) =>
	query.terms.every(
		(t, i) =>
			ws.has(t) ||
			(query.prefix &&
				i === query.terms.length - 1 &&
				[...ws].some((w) => w.startsWith(t))),
	);

export function warmSearch(agents: MockAgent[]) {
	for (const a of agents)
		if (a.hasTranscript) for (const e of logFor(a).events) indexed(e);
}

export function searchMessages(
	q: string,
	agents: MockAgent[],
	opts: {
		row: (a: MockAgent) => W.AgentRow;
		unreachable: (a: MockAgent) => boolean;
		agent?: string;
	},
): W.MessageSearchResponse {
	const query = parseQuery(q);
	if (!query) return { q, hits: [], agents: [] };
	const now = Date.now();
	const missing = new Set<string>();
	const found: { hit: W.MessageHit; agent: MockAgent }[] = [];
	const child = opts.agent ? subagentById(opts.agent) : undefined;
	for (const a of agents) {
		if (!(child ? child.hasTranscript : a.hasTranscript)) continue;
		if (opts.agent !== undefined && a.id !== (child?.parentId ?? opts.agent))
			continue;
		if (opts.unreachable(a)) {
			missing.add(a.machine);
			continue;
		}
		const events = child
			? (subagentTranscript(child.id)?.events ?? [])
			: logFor(a).events;
		const mine: { hit: W.MessageHit; agent: MockAgent }[] = [];
		events.forEach((e, i) => {
			const picked = indexed(e);
			if (!picked || !hasAll(query, picked.words)) return;
			const snip = snippet(query, picked.text);
			mine.push({
				agent: a,
				hit: {
					agentId: child?.id ?? a.id,
					eventId: e.id,
					ts: e.ts,
					role: picked.role,
					...(e.from ? { from: e.from } : {}),
					snippet: snip.text,
					marks: snip.marks,
					cursor: i >= events.length - NEWEST_PAGE ? null : String(i + 1),
					score: score(
						query,
						{ text: picked.text, ts: e.ts, role: picked.role },
						now,
					),
				},
			});
		});
		if (opts.agent !== undefined) {
			const hits = mine.map((m) => m.hit).slice(-AGENT_HITS);
			return { q, hits, agents: !child && hits.length ? [opts.row(a)] : [] };
		}
		mine.sort((x, y) => y.hit.score - x.hit.score || y.hit.ts - x.hit.ts);
		found.push(...mine.slice(0, PER_AGENT));
	}
	if (opts.agent !== undefined)
		return {
			q,
			hits: [],
			agents: [],
			...(missing.size
				? { partial: true as const, missing: [...missing] }
				: {}),
		};
	found.sort((x, y) => y.hit.score - x.hit.score || y.hit.ts - x.hit.ts);
	const top = found.slice(0, MAX_HITS);
	const rows = new Map<string, W.AgentRow>();
	for (const { agent } of top)
		if (!rows.has(agent.id)) rows.set(agent.id, opts.row(agent));
	return {
		q,
		hits: top.map((f) => f.hit),
		agents: [...rows.values()],
		...(missing.size ? { partial: true as const, missing: [...missing] } : {}),
	};
}
