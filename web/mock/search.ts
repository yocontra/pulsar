import type { Hono } from "hono";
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
	parseSelector,
	type Selector,
	withoutKey,
} from "../../src/selector.ts";
import {
	AGENT_HITS,
	MAX_HITS,
	pick,
} from "../../src/service/message-search.ts";
import { isAutoTag } from "../../src/tags.ts";
import type { TranscriptEvent } from "../../src/transcripts/types.ts";
import { type MockAgent, machineByName } from "./data.ts";
import { agentOr404, badRequest, enumParam, err, intParam } from "./http.ts";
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

const FACET_KEYS: W.FacetKey[] = [
	"machine",
	"project",
	"harness",
	"model",
	"branch",
	"status",
	"pr",
	"role",
	"tag",
];
function facetValues(r: W.AgentRow, key: W.FacetKey): string[] {
	if (key === "machine") return r.machine ? [r.machine] : [];
	if (key === "pr" || key === "role")
		return r.tags
			.filter((t) => t.startsWith(`${key}:`))
			.map((t) => t.slice(key.length + 1));
	if (key === "tag")
		return r.tags.filter(
			(t) =>
				!isAutoTag(t) &&
				!t.startsWith("pr:") &&
				!t.startsWith("role:") &&
				!t.startsWith("needs:"),
		);
	const v = r[key];
	return v ? [v] : [];
}
const facetTerm = (key: W.FacetKey, value: string) => {
	if (key !== "tag") return `${key}=${value}`;
	const c = value.indexOf(":");
	return c > 0 ? `${value.slice(0, c)}=${value.slice(c + 1)}` : value;
};

export function mountSearchRoutes(
	app: Hono,
	deps: {
		agents: MockAgent[];
		row: (a: MockAgent) => W.AgentRow;
		matching: (s: string | Selector | null | undefined) => MockAgent[];
		sortAgents: (l: MockAgent[], sort?: W.AgentSort) => MockAgent[];
		groupBy: <T, K>(xs: T[], key: (x: T) => K) => Map<K, T[]>;
		machineNodeId: (m: string) => string;
		projectNodeId: (p: string | null) => string;
	},
) {
	app.get("/facets", (c) => {
		const selector = parseSelector(c.req.query("selector") ?? "*");
		const facet = enumParam(c, "facet", FACET_KEYS);
		const needle = (c.req.query("q") ?? "").toLowerCase();
		const top = intParam(c, "top", 8, 100);
		const total = deps.matching(selector).length;
		const one = (key: W.FacetKey): W.Facet => {
			const counts = new Map<string, number>();
			for (const a of deps.matching(withoutKey(selector, key)))
				for (const v of new Set(facetValues(deps.row(a), key)))
					if (!needle || v.toLowerCase().includes(needle))
						counts.set(v, (counts.get(v) ?? 0) + 1);
			const sorted = [...counts].sort(
				(a, b) => b[1] - a[1] || a[0].localeCompare(b[0]),
			);
			return {
				values: sorted.slice(0, top).map(([value, count]) => ({
					value,
					count,
					term: facetTerm(key, value),
				})),
				more: Math.max(0, sorted.length - top),
			};
		};
		return c.json(
			facet
				? { total, facet, ...one(facet) }
				: {
						total,
						facets: Object.fromEntries(
							FACET_KEYS.map((k) => [k, one(k)]),
						) as Record<W.FacetKey, W.Facet>,
					},
		);
	});
	app.get("/search", (c) => {
		const needle = (c.req.query("q") ?? "").trim().toLowerCase();
		if (!needle)
			return c.json({ machines: [], projects: [], agents: [], tags: [] });
		const hit = (v: string | null | undefined) =>
			Boolean(v?.toLowerCase().includes(needle));
		return c.json({
			machines: [...deps.groupBy(deps.agents, (a) => a.machineId)]
				.filter(([id]) => hit(id))
				.map(([id, l]) => ({
					id: deps.machineNodeId(id),
					machineId: id,
					name: id,
					agents: l.length,
				}))
				.sort((a, b) => a.name.localeCompare(b.name))
				.slice(0, 5),
			projects: [...deps.groupBy(deps.agents, (a) => a.project)]
				.filter(([p]) => hit(p))
				.map(([p, l]) => ({
					id: deps.projectNodeId(p),
					name: p ?? "",
					agents: l.length,
					machines: new Set(l.map((a) => a.machineId)).size,
				}))
				.sort((a, b) => b.agents - a.agents || a.name.localeCompare(b.name))
				.slice(0, 5),
			agents: deps
				.sortAgents(
					deps.agents.filter(
						(a) =>
							hit(a.name) ||
							hit(a.id) ||
							hit(a.branch) ||
							hit(a.activity) ||
							hit(a.model),
					),
				)
				.slice(0, 5)
				.map(deps.row),
			tags: [
				...deps.agents
					.flatMap((a) => a.tags.filter(hit))
					.reduce(
						(m, t) => m.set(t, (m.get(t) ?? 0) + 1),
						new Map<string, number>(),
					),
			]
				.sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
				.slice(0, 5)
				.map(([tag, count]) => ({ tag, count, term: facetTerm("tag", tag) })),
		});
	});
	app.get("/sessions/saved", (c) => c.json({ items: [] }));
	app.get("/search/messages", (c) => {
		const text = c.req.query("q") ?? "";
		if (text.length > 200) throw badRequest("q: too long");
		if (c.req.query("saved") === "1")
			return c.json({ q: text, hits: [], agents: [] });
		const one = c.req.query("agent");
		if (one) {
			const a = agentOr404(subagentById(one)?.parentId ?? one);
			const link = machineByName.get(a.machineId)?.link;
			if (link === "asleep" || link === "daemon-down")
				throw err(504, "unreachable", `${a.machine} is unreachable`, {
					machine: a.machine,
				});
		}
		return c.json(
			searchMessages(text, deps.agents, {
				row: deps.row,
				...(one ? { agent: one } : {}),
				unreachable: (a) => {
					const link = machineByName.get(a.machineId)?.link;
					return link === "asleep" || link === "daemon-down";
				},
			}),
		);
	});
}
