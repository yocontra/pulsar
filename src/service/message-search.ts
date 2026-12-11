import { createHash, randomUUID } from "node:crypto";
import type {
	AgentRow,
	MessageHit,
	MessageSearchResponse,
	SavedSearchCoverage,
	SavedSessionHit,
} from "../http/wire.ts";
import { debugLog } from "../log.ts";
import { fail, RpcError } from "../rpc.ts";
import {
	type Doc,
	type DocRole,
	MessageIndex,
	type PollHead,
	type PollProgress,
} from "../search/index.ts";
import { redactSecrets } from "../search/redact.ts";
import {
	matches,
	parseQuery,
	type Query,
	score,
	snippet,
} from "../search/text.ts";
import type { Store } from "../store.ts";
import { visibleSystemTitle } from "../transcripts/system-title.ts";
import type { TranscriptEvent } from "../transcripts/types.ts";
import type { Agent } from "../types.ts";
import { type Principal, principalLabel } from "./caller.ts";
import {
	isLocalSubagentId,
	type SavedSearchPeer,
	splitAddress,
} from "./pool.ts";
import type { Registry } from "./registry.ts";
import type { TranscriptPageResult, Transcripts } from "./transcripts.ts";
import { defined } from "./util.ts";
import type { Views } from "./views.ts";

export const BACKFILL_MS = 60_000;
export const RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
export const FIRST_PASS_PAGES = 25;
const POLL_HISTORY_PAGES = 6;
const WRITE_CHUNK = 25;
const TEXT_CAP = 8000;
export const MAX_HITS = 20;
const PER_AGENT = 5;
export const AGENT_HITS = 200;
const SCOPED_SEARCH_PAGES = 6;
const SAVED_SESSIONS = 12;
const SAVED_PAGES = 2;
const SAVED_DEADLINE_MS = 2500;
const SAVED_CURSOR_TTL = 10 * 60_000;
type SavedKey = Pick<SavedSessionHit, "id" | "lastSeen">;
type SavedPosition = {
	before?: SavedKey;
	current?: SavedKey;
	page?: string;
	partial?: boolean;
};
type PoolSavedPosition = {
	local?: string;
	localStatus?: SavedSearchCoverage["status"];
	peers: SavedSearchPeer[];
};

class SavedCursors<T> {
	private readonly entries = new Map<
		string,
		{ scope: string; until: number; position: T }
	>();

	read(token: string, scope: string): T {
		const entry = this.entries.get(token);
		if (!entry || entry.scope !== scope || entry.until < Date.now())
			fail("bad_cursor", "Saved search expired. Start the search again.");
		return entry.position;
	}

	put(scope: string, position: T): string {
		while (this.entries.size >= 128) {
			const oldest = this.entries.keys().next().value;
			if (oldest === undefined) break;
			this.entries.delete(oldest);
		}
		const token = randomUUID();
		this.entries.set(token, {
			scope,
			position,
			until: Date.now() + SAVED_CURSOR_TTL,
		});
		return token;
	}
}
const SCOPED_CACHE_CHARS = 1_000_000;
const SCOPED_CACHE_PAGES = 24;
type ScopedPage = { docs: Doc[]; older: string | null; bytes: number };
type SearchPosition = { page: string | null; after?: string };

export interface LocalHits {
	hits: MessageHit[];
	nextCursor?: string;
}

const yieldLoop = () => new Promise<void>((r) => setImmediate(r));

export class MessageSearch {
	readonly index: MessageIndex;
	/** `PULSAR_NO_SEARCH`: nothing is indexed and every search finds nothing. */
	readonly off: boolean;
	private readonly transcripts: Transcripts;
	private readonly archivedId?: (id: string) => Promise<string | undefined>;
	private readonly savedCandidates?: (
		limit: number,
		before?: SavedKey,
	) => SavedSessionHit[];
	private readonly savedRow?: (id: string) => AgentRow | undefined;
	private savedScanning = false;
	private readonly savedCursors = new SavedCursors<SavedPosition>();
	private readonly poolSavedCursors = new SavedCursors<PoolSavedPosition>();
	private readonly machineId: string;
	private readonly registry: Registry;
	private readonly views: Views;
	private readonly redact: (text: string) => string;
	private readonly now: () => number;
	private readonly scopedPages = new Map<string, ScopedPage>();
	private scopedPageBytes = 0;
	private readonly polling = new Map<string, Promise<number>>();

	constructor(deps: {
		store: Store;
		transcripts: Transcripts;
		archivedId?: (id: string) => Promise<string | undefined>;
		savedCandidates?: (limit: number, before?: SavedKey) => SavedSessionHit[];
		savedRow?: (id: string) => AgentRow | undefined;
		registry: Registry;
		views: Views;
		engine?: "fts5" | "memory";
		off?: boolean;
		redact?: (text: string) => string;
		now?: () => number;
	}) {
		this.index = new MessageIndex(
			deps.store.db,
			deps.engine ? { engine: deps.engine } : {},
		);
		this.off = deps.off ?? false;
		this.machineId = deps.store.machineId();
		this.transcripts = deps.transcripts;
		this.archivedId = deps.archivedId;
		this.savedCandidates = deps.savedCandidates;
		this.savedRow = deps.savedRow;
		this.registry = deps.registry;
		this.views = deps.views;
		this.redact = deps.redact ?? redactSecrets;
		this.now = deps.now ?? Date.now;
	}

	/** The index rows for a batch of events (cursor: the page that held them). */
	docsFrom(
		agentId: string,
		events: TranscriptEvent[],
		cursor: string | null,
		cutoff = this.now() - RETENTION_MS,
	): Doc[] {
		const docs: Doc[] = [];
		for (const e of events) {
			// A missing or bad time fails this too.
			if (e.sidechain || !(e.ts >= cutoff)) continue;
			const picked = pick(e);
			if (!picked) continue;
			// Redact before the cut, so a secret across the cap still matches.
			const text = this.redact(picked.text.slice(0, TEXT_CAP + 1024))
				.slice(0, TEXT_CAP)
				.trim();
			if (!text) continue;
			docs.push({
				agentId,
				eventId: e.id,
				ts: e.ts,
				role: picked.role,
				from: e.from ?? null,
				text,
				cursor,
			});
		}
		return docs;
	}

	private liveAgent(id: string) {
		const agent = this.registry.find(id);
		return agent && agent.status !== "gone" ? agent : undefined;
	}
	/** The tailer's live feed: this machine's agents only. */
	tap = (agentId: string, events: TranscriptEvent[]) => {
		if (this.off || agentId.includes("/") || !this.liveAgent(agentId)) return;
		this.index.upsert(this.polledDocs(agentId, events, null));
	};

	/**
	 * One backfill pass over this machine's agents. A log file is read from
	 * its end back to where the last pass stopped (the first time: at most
	 * `FIRST_PASS_PAGES` pages), so a restart resumes instead of starting
	 * over. A file that shrank or moved is indexed again from scratch.
	 */
	async backfill(): Promise<number> {
		let n = 0;
		for (const agent of this.registry.all()) {
			if (agent.id.includes("/") || agent.status === "gone") continue;
			try {
				n += await this.backfillAgent(agent.id);
			} catch (e) {
				debugLog(`search backfill ${agent.id}: ${(e as Error).message}`);
			}
			await yieldLoop();
		}
		return n;
	}

	/** Writes a page's rows a few at a time, yielding between (FTS5 inserts add up). */
	private async write(docs: Doc[]) {
		for (let i = 0; i < docs.length; i += WRITE_CHUNK) {
			this.index.upsert(docs.slice(i, i + WRITE_CHUNK));
			await yieldLoop();
		}
	}

	private polledDocs(
		id: string,
		events: TranscriptEvent[],
		cursor: string | null,
	) {
		// A batch can contain more than one revision of a provider event.
		const latest = [...new Map(events.map((e) => [e.id, e])).values()];
		const docs = this.docsFrom(id, latest, cursor),
			publicIds = new Set(docs.map((d) => d.eventId));
		this.index.removeEvents(
			id,
			latest.filter((e) => !publicIds.has(e.id)).map((e) => e.id),
		);
		return docs;
	}
	private async backfillPoll(id: string) {
		const latest = await this.transcripts.page(id, null);
		if (!latest.available || !this.liveAgent(id)) return 0;
		if (this.index.state(id)?.path) await this.index.forgetAgent(id);
		await this.write(this.polledDocs(id, latest.events, null));
		const cursor = latest.cursor;
		if (cursor !== null && !safePollCursor(cursor)) return latest.events.length;
		const head: PollHead = {
			last: latest.events.length
				? searchAnchor(latest.events.at(-1)!.id)
				: null,
			older: cursor,
		};
		if (cursor === null) {
			await this.index.removeAbsent(
				id,
				latest.events.map((e) => e.id),
			);
		}
		const stored = this.index.pollProgress(id);
		const progress: PollProgress = stored ?? { covered: null, scan: null };
		let read = latest.events.length;
		// Finish the saved window first, even if the newest page has moved.
		// The next pass fills the gap from that newer head to this window.
		if (!progress.scan || cursor === null) {
			const covered = progress.covered;
			if (
				!cursor ||
				(covered && covered.older === cursor && reachesHead(latest, covered))
			) {
				if (
					progress.covered?.last !== head.last ||
					progress.covered?.older !== head.older ||
					progress.scan
				)
					this.index.savePollProgress(id, { covered: head, scan: null });
				return read;
			}
			progress.scan = {
				head,
				cursor,
				cycleAnchor: cursor,
				cycleLength: 0,
				cyclePower: 1,
			};
		}
		const scan = progress.scan;
		// On a small append the previous head is still visible, but its oldest events
		// may have moved one page back. Refresh that adjacent page's deep links once.
		const bridgeAdjacent =
			!!progress.covered &&
			scan.cursor === cursor &&
			scan.head.last === head.last &&
			progress.covered.last !== head.last &&
			reachesHead(latest, progress.covered);
		for (let i = 0; i < POLL_HISTORY_PAGES; i++) {
			const at = scan.cursor;
			let page: TranscriptPageResult;
			try {
				page = await this.transcripts.page(id, at);
			} catch (e) {
				if (e instanceof RpcError && e.code === "bad_cursor") {
					// Retry from a changed head. An unchanged invalid cursor cannot make progress.
					this.index.savePollProgress(id, {
						covered: scan.head.older === head.older ? scan.head : null,
						scan: null,
					});
					return read;
				}
				throw e;
			}
			if (!page.available || !this.liveAgent(id)) break;
			await this.write(this.polledDocs(id, page.events, at));
			read += page.events.length;
			const next = page.cursor;
			const expired =
				page.events.length > 0 &&
				page.events.every((e) => e.ts > 0 && e.ts < this.now() - RETENTION_MS);
			if (
				!next ||
				!safePollCursor(next) ||
				expired ||
				bridgeAdjacent ||
				reachesHead(page, progress.covered) ||
				next === at ||
				next === scan.cycleAnchor
			) {
				progress.covered = scan.head;
				progress.scan = null;
				break;
			}
			// Brent's cycle detector persists across passes, with constant space.
			if (++scan.cycleLength === scan.cyclePower) {
				scan.cycleAnchor = next;
				scan.cyclePower *= 2;
				scan.cycleLength = 0;
			}
			scan.cursor = next;
			await yieldLoop();
		}
		this.index.savePollProgress(id, progress);
		return read;
	}

	/** Indexes what is new in one agent's transcript; returns events read. */
	async backfillAgent(agentId: string): Promise<number> {
		if (this.off || !this.liveAgent(agentId)) return 0;
		const src = await this.transcripts.source(agentId);
		if (!src) return 0;
		if (src.kind === "poll") {
			let work = this.polling.get(agentId);
			if (!work) {
				work = this.backfillPoll(agentId).finally(() =>
					this.polling.delete(agentId),
				);
				this.polling.set(agentId, work);
			}
			return work;
		}
		let state = this.index.state(agentId);
		if (state && (state.path !== src.path || src.size < state.top)) {
			await this.index.forgetAgent(agentId);
			state = null;
		}
		if (state && state.top === src.size) return 0;
		const top = state?.top ?? 0;
		const cutoff = this.now() - RETENTION_MS;
		// Explicit cursors only: a page asked for by byte offset is the same
		// page later (the log only grows), so a hit can open it again.
		let cursor = String(src.size);
		let read = 0;
		for (let pages = 1; ; pages++) {
			const page = await this.transcripts.page(agentId, cursor);
			// Not readable now: keep where we were, so the next pass reads it all.
			if (!page.available || !this.liveAgent(agentId)) return read;
			read += page.events.length;
			await this.write(this.docsFrom(agentId, page.events, cursor));
			const begin = page.cursor;
			if (!begin || Number(begin) <= top) break;
			if (!state && pages >= FIRST_PASS_PAGES) break;
			const newest = page.events.reduce((m, e) => Math.max(m, e.ts), 0);
			if (page.events.length > 0 && newest < cutoff) break;
			cursor = begin;
			await yieldLoop();
		}
		this.index.setState(agentId, { path: src.path, top: src.size });
		return read;
	}

	/** Forgets events past retention. */
	prune(): Promise<number> {
		return this.index.prune(this.now() - RETENTION_MS);
	}

	/**
	 * This machine's hits for `q`, best first (at most `PER_AGENT` per agent).
	 * With `agentId`: that agent's hits only, oldest first, up to
	 * `AGENT_HITS` (the find bar steps through them in reading order).
	 */
	local(q: string, opts: { agentId?: string; limit?: number } = {}): LocalHits {
		const query = parseQuery(q);
		if (!query || this.off) return { hits: [] };
		const now = this.now();
		if (opts.agentId) {
			const limit = clamp(opts.limit ?? AGENT_HITS, AGENT_HITS);
			const docs = this.liveAgent(opts.agentId)
				? this.index.find(query, { agentId: opts.agentId, limit })
				: [];
			return {
				hits: docs
					.sort((a, b) => a.ts - b.ts)
					.map((d) => toHit(query, d, score(query, d, now))),
			};
		}
		const limit = clamp(opts.limit ?? MAX_HITS, MAX_HITS);
		const scored = this.index
			.find(query)
			.filter((d) => this.liveAgent(d.agentId))
			.map((d) => ({ d, s: score(query, d, now) }))
			.sort((a, b) => b.s - a.s || b.d.ts - a.d.ts);
		const perAgent = new Map<string, number>();
		const hits: MessageHit[] = [];
		for (const { d, s } of scored) {
			const n = perAgent.get(d.agentId) ?? 0;
			if (n >= PER_AGENT) continue;
			perAgent.set(d.agentId, n + 1);
			hits.push(toHit(query, d, s));
			if (hits.length >= limit) break;
		}
		return { hits };
	}

	/** Search exact child and archived transcript pages on demand. Redacted pages are cached outside the index. */
	async scopedLocal(
		q: string,
		agentId: string,
		limit: number,
		continuation?: string,
		range: {
			pages?: number;
			signal?: AbortSignal;
			deadline?: AbortSignal;
			includeOlder?: boolean;
		} = {},
	): Promise<LocalHits> {
		const query = parseQuery(q);
		if (!query || this.off) return { hits: [] };
		const now = this.now();
		limit = clamp(limit, AGENT_HITS);
		let sourceId = agentId;
		const child = isLocalSubagentId(agentId);
		const known = child ? undefined : this.registry.find(agentId);
		const live = !!known && known.status !== "gone";
		if (!child && !live) {
			const archived = await this.archivedId?.(agentId);
			if (!archived) {
				if (range.includeOlder)
					fail("unreachable", "Saved transcript is unavailable");
				return { hits: [] };
			}
			sourceId = archived;
		}
		range.signal?.throwIfAborted();
		const source = await this.transcripts.source(sourceId, true);
		// Search native history immediately, including older pages still being indexed.
		if (live && source?.kind !== "poll") {
			if (continuation) fail("bad_cursor", "Invalid live search cursor");
			return this.local(q, { agentId, limit });
		}
		if (!source) {
			if (range.includeOlder)
				fail("unreachable", "Saved transcript is unavailable");
			return { hits: [] };
		}
		const scope = createHash("sha256")
			.update(
				JSON.stringify([
					agentId,
					sourceId,
					q,
					source.kind === "file" ? [source.path, source.identity] : null,
				]),
			)
			.digest("base64url");
		let pos = continuation
			? readPosition(continuation, scope)
			: { page: source.kind === "file" ? String(source.size) : null };
		const hits: MessageHit[] = [];
		const seen = new Set<string>();
		const pages = range.pages ?? SCOPED_SEARCH_PAGES;
		const cutoff = range.includeOlder ? 1 : now - RETENTION_MS;
		for (let i = 0; i < pages; i++) {
			range.signal?.throwIfAborted();
			const key =
				source.kind === "file"
					? JSON.stringify([
							agentId,
							source.path,
							source.identity,
							source.revision,
							pos.page,
							range.includeOlder ?? false,
						])
					: null;
			const page = await this.readScopedPage(
				agentId,
				sourceId,
				pos.page,
				key,
				cutoff,
			);
			if (!page) fail("unreachable", "The transcript changed during search");
			const { docs, older } = page;
			const offset = pos.after
				? docs.findIndex((d) => searchAnchor(d.eventId) === pos.after) + 1
				: 0;
			if (pos.after && !offset)
				fail("bad_cursor", "The transcript search page changed");
			for (let n = offset; n < docs.length; n++) {
				const doc = docs[n]!;
				if (seen.has(doc.eventId) || doc.ts < cutoff) continue;
				seen.add(doc.eventId);
				if (!matches(query, doc.text)) continue;
				hits.push(toHit(query, doc, score(query, doc, now)));
				if (hits.length === limit) {
					const next =
						n + 1 < docs.length
							? { page: pos.page, after: searchAnchor(doc.eventId) }
							: older && { page: older };
					return searchPage(hits, scope, next || undefined);
				}
			}
			if (!older || older === pos.page) break;
			pos = { page: older };
			if (i + 1 === pages || range.deadline?.aborted)
				return searchPage(hits, scope, pos);
			await yieldLoop();
		}
		return searchPage(hits, scope);
	}

	private async readScopedPage(
		agentId: string,
		sourceId: string,
		cursor: string | null,
		key: string | null,
		cutoff: number,
	) {
		const cached = key && this.scopedPages.get(key);
		if (key && cached) {
			this.scopedPages.delete(key);
			this.scopedPages.set(key, cached);
			return cached;
		}
		const page: TranscriptPageResult | null = await this.transcripts
			.page(sourceId, cursor)
			.catch((e: unknown) => {
				if (e instanceof RpcError && e.code === "not_found") return null;
				throw e;
			});
		if (!page?.available) return null;
		const docs = this.docsFrom(agentId, page.events, cursor, cutoff).reverse();
		const bytes = docs.reduce(
			(n, d) =>
				n + d.text.length + d.eventId.length + (d.from?.length ?? 0) + 100,
			0,
		);
		const value = { docs, older: page.cursor, bytes };
		if (key && bytes <= SCOPED_CACHE_CHARS && !this.scopedPages.has(key)) {
			while (
				this.scopedPages.size >= SCOPED_CACHE_PAGES ||
				this.scopedPageBytes + bytes > SCOPED_CACHE_CHARS
			) {
				const first = this.scopedPages.keys().next().value;
				if (first === undefined) break;
				this.scopedPageBytes -= this.scopedPages.get(first)!.bytes;
				this.scopedPages.delete(first);
			}
			this.scopedPages.set(key, value);
			this.scopedPageBytes += bytes;
		}
		return value;
	}

	private savedScope(q: string, as: Principal) {
		if (as.kind !== "human" && as.kind !== "terminal")
			fail("forbidden", "Only the operator may search saved messages");
		return JSON.stringify([principalLabel(as), q]);
	}

	/** Read a bounded range of verified local archives without indexing their contents. */
	async saved(
		q: string,
		as: Principal,
		limit = MAX_HITS,
		client?: AbortSignal,
		cursor?: string,
	): Promise<MessageSearchResponse> {
		const scope = this.savedScope(q, as);
		const local = { machineId: this.machineId, machine: this.registry.machine };
		const empty = { q, hits: [], agents: [] };
		if (!parseQuery(q)) return empty;
		if (this.off || !this.savedCandidates)
			return {
				...empty,
				savedLimited: true,
				savedCoverage: [{ ...local, status: "disabled" }],
			};
		if (this.savedScanning)
			fail("unreachable", "A saved message search is in progress");
		const position = cursor ? { ...this.savedCursors.read(cursor, scope) } : {};
		this.savedScanning = true;
		try {
			const deadline = AbortSignal.timeout(SAVED_DEADLINE_MS);
			const sessions: SavedKey[] = position.current
				? [
						position.current,
						...this.savedCandidates(SAVED_SESSIONS, position.current),
					]
				: this.savedCandidates(SAVED_SESSIONS + 1, position.before);
			const hits: MessageHit[] = [];
			let more = sessions.length > SAVED_SESSIONS;
			for (const session of sessions.slice(0, SAVED_SESSIONS)) {
				client?.throwIfAborted();
				if (deadline.aborted) {
					more = true;
					break;
				}
				const before = { id: session.id, lastSeen: session.lastSeen };
				if (!this.liveAgent(session.id)) {
					try {
						const found = await this.scopedLocal(
							q,
							session.id,
							clamp(limit, MAX_HITS) - hits.length,
							position.page,
							{
								pages: SAVED_PAGES,
								signal: client,
								deadline,
								includeOlder: true,
							},
						);
						// Page every hit from the searched segment before moving the cursor.
						hits.push(...found.hits);
						if (found.nextCursor) {
							position.current = before;
							position.page = found.nextCursor;
							more = true;
							break;
						}
					} catch (e) {
						client?.throwIfAborted();
						position.partial = true;
						if (!deadline.aborted)
							debugLog(`search saved ${session.id}: ${(e as Error).message}`);
					}
				}
				position.before = before;
				delete position.page;
				delete position.current;
				if (
					hits.length >= clamp(limit, MAX_HITS) &&
					session !== sessions.at(-1)
				) {
					more = true;
					break;
				}
			}
			const agents = [...new Set(hits.map((hit) => hit.agentId))]
				.map((id) => this.savedRow?.(id))
				.filter((row): row is AgentRow => !!row);
			return {
				q,
				hits: hits.sort((a, b) => b.score - a.score || b.ts - a.ts),
				agents,
				savedCoverage: [
					{
						...local,
						status: more ? "more" : position.partial ? "partial" : "complete",
					},
				],
				...defined({
					savedLimited: more || position.partial ? (true as const) : undefined,
					nextCursor: more ? this.savedCursors.put(scope, position) : undefined,
				}),
			};
		} finally {
			this.savedScanning = false;
		}
	}

	async savedAcrossPool(
		q: string,
		as: Principal,
		limit: number,
		client: AbortSignal,
		cursor?: string,
	): Promise<MessageSearchResponse> {
		const scope = this.savedScope(q, as);
		const pool = this.registry.pool;
		if (this.off || !parseQuery(q) || !pool?.searchSavedMessages)
			return this.saved(q, as, limit, client, cursor);
		const previous = cursor
			? this.poolSavedCursors.read(cursor, scope)
			: undefined;
		const [home, peers] = await Promise.all([
			previous?.localStatus && !previous.local
				? null
				: this.saved(q, as, limit, client, previous?.local),
			pool.searchSavedMessages(q, as, limit, previous?.peers ?? []),
		]);
		client.throwIfAborted();
		const localStatus =
			home?.savedCoverage?.[0]?.status ?? previous?.localStatus ?? "complete";
		const hits = [...(home?.hits ?? [])];
		const rows = [...(home?.agents ?? [])];
		for (const peer of peers) {
			for (const raw of peer.hits ?? []) {
				const hit = cleanHit(raw, peer.machineId);
				if (hit) hits.push(hit);
			}
			for (const row of peer.agents ?? []) {
				if (
					!row ||
					typeof row.id !== "string" ||
					row.id.includes("/") ||
					typeof row.name !== "string" ||
					typeof row.harness !== "string"
				)
					continue;
				const id = `${peer.machineId}/${row.id}`;
				rows.push({ ...row, id, machine: peer.machine, archived: true });
			}
		}
		const next: PoolSavedPosition = {
			local: home?.nextCursor,
			localStatus,
			peers: peers.map(({ hits: _hits, agents: _agents, ...peer }) => peer),
		};
		const savedCoverage: SavedSearchCoverage[] = [
			{
				machineId: this.machineId,
				machine: this.registry.machine,
				status: localStatus,
			},
			...peers.map(({ machineId, machine, status }) => ({
				machineId,
				machine,
				status,
			})),
		];
		const more = !!next.local || peers.some(({ cursor }) => !!cursor);
		return {
			q,
			hits: hits.sort((a, b) => b.score - a.score || b.ts - a.ts),
			agents: rows,
			savedCoverage,
			...defined({
				savedLimited: savedCoverage.some(({ status }) => status !== "complete")
					? (true as const)
					: undefined,
				nextCursor: more ? this.poolSavedCursors.put(scope, next) : undefined,
			}),
		};
	}

	async search(
		q: string,
		as: Principal,
		opts: { limit?: number; agent?: string; cursor?: string } = {},
	): Promise<MessageSearchResponse> {
		const agent = opts.agent ?? (as.kind === "agent" ? as.agentId : undefined);
		const pool = this.registry.pool;
		if (this.off) return { q, hits: [], agents: [] };
		if (opts.cursor && !agent)
			fail("bad_cursor", "Invalid transcript search cursor");
		let hits: MessageHit[] = [];
		let missing: string[] = [];
		let nextCursor: string | undefined;
		if (agent !== undefined) {
			const limit = clamp(opts.limit ?? AGENT_HITS, AGENT_HITS);
			const remote = splitAddress(agent);
			const known = remote ? pool?.get(agent) : undefined;
			if (remote && pool && (known || pool.machine(remote.machineId))) {
				if (pool.searchAgentMessages && parseQuery(q)) {
					const { machineId, localId } = remote;
					const paged =
						isLocalSubagentId(localId) || !known || known.status === "gone";
					const theirs: LocalHits & { legacyRange?: true } = await pool
						.searchAgentMessages(agent, q, limit, as, opts.cursor)
						.catch((e: unknown) => {
							// Older homes may reject a saved ID that left their live registry.
							if (
								e instanceof RpcError &&
								(e.code === "unsupported" ||
									e.code === "bad_request" ||
									(paged && e.code === "not_found"))
							)
								return {
									hits: [],
									...(paged && { legacyRange: true }),
								};
							throw e;
						});
					nextCursor = theirs.nextCursor;
					if (theirs.legacyRange)
						missing.push(pool.machine(machineId)?.name ?? machineId);
					for (const h of theirs.hits) {
						const hit = cleanHit(h, machineId, localId);
						if (hit?.agentId === agent) hits.push(hit);
					}
					hits.sort((a, b) => a.ts - b.ts);
					hits = hits.slice(0, limit);
				}
			} else if (!remote) {
				const result = await this.scopedLocal(q, agent, limit, opts.cursor);
				hits = result.hits;
				nextCursor = result.nextCursor;
			}
		} else {
			const limit = clamp(opts.limit ?? MAX_HITS, MAX_HITS);
			hits = this.local(q, { limit }).hits;
			if (pool?.searchMessages && parseQuery(q)) {
				const remote = await pool.searchMessages(q, limit, as);
				missing = remote.missing;
				for (const { machineId, hits: theirs } of remote.answers)
					for (const h of theirs) {
						const hit = cleanHit(h, machineId);
						if (hit && this.liveAgent(hit.agentId)) hits.push(hit);
					}
			}
			hits.sort((a, b) => b.score - a.score || b.ts - a.ts);
			hits = hits.slice(0, limit);
		}
		const agents = new Map<string, AgentRow>();
		for (const h of hits) {
			if (agents.has(h.agentId)) continue;
			const row = this.registry.find(h.agentId) as Agent | undefined;
			if (row) agents.set(h.agentId, this.views.row(row));
		}
		return {
			q,
			hits,
			agents: [...agents.values()],
			...defined({
				nextCursor,
				partial: missing.length ? (true as const) : undefined,
				missing: missing.length ? missing : undefined,
			}),
		};
	}
}

function safePollCursor(value: string): boolean {
	return (
		typeof value === "string" &&
		value.length > 0 &&
		value.length <= 2048 &&
		!/\p{Cc}/u.test(value)
	);
}
function reachesHead(page: TranscriptPageResult, head: PollHead | null) {
	if (!head) return false;
	return (
		(head.last !== null &&
			page.events.some((e) => searchAnchor(e.id) === head.last)) ||
		(head.last === null && head.older === page.cursor)
	);
}

function searchAnchor(eventId: string): string {
	return createHash("sha256").update(eventId).digest("base64url");
}

function searchPage(
	hits: MessageHit[],
	scope: string,
	next?: SearchPosition,
): LocalHits {
	return {
		hits: hits.sort((a, b) => a.ts - b.ts),
		...(next && {
			nextCursor: Buffer.from(
				JSON.stringify([scope, next.page, next.after]),
			).toString("base64url"),
		}),
	};
}

function readPosition(token: string, scope: string): SearchPosition {
	try {
		if (!/^[A-Za-z0-9_-]{1,4096}$/.test(token)) throw new Error();
		const [key, page, after] = JSON.parse(
			Buffer.from(token, "base64url").toString(),
		);
		if (
			key !== scope ||
			(page !== null &&
				(typeof page !== "string" || page.length > 2000 || !page)) ||
			(after !== null &&
				(typeof after !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(after)))
		)
			throw new Error();
		return { page, ...(after && { after }) };
	} catch {
		fail("bad_cursor", "Invalid transcript search cursor");
	}
}

const clamp = (n: number, max: number) =>
	Math.max(1, Math.min(Math.floor(n) || 1, max));

/** What of an event the index keeps, and as whose words (null: nothing). */
export function pick(
	e: TranscriptEvent,
): { role: DocRole; text: string } | null {
	if (e.subtype === "hidden") return null;
	if (e.kind === "system") {
		const title = visibleSystemTitle(e);
		return title ? { role: "system", text: title } : null;
	}
	if (e.kind === "tool_call") {
		const title = e.tool?.summary ?? e.tool?.name;
		return title ? { role: "tool", text: title } : null;
	}
	if (e.kind === "peer" || e.role === "peer")
		return e.kind === "peer" || e.kind === "text"
			? { role: "peer", text: e.text }
			: null;
	if (e.kind !== "text") return null;
	// A team or task notice is never the operator's own words.
	if (e.notice) return { role: "peer", text: e.text };
	if (e.role === "user") return { role: "user", text: e.text };
	if (e.role === "assistant") return { role: "agent", text: e.text };
	return null;
}

function toHit(
	query: Query,
	d: {
		agentId: string;
		eventId: string;
		ts: number;
		role: DocRole;
		from: string | null;
		text: string;
		cursor: string | null;
	},
	s: number,
): MessageHit {
	const snip = snippet(query, d.text);
	return {
		agentId: d.agentId,
		eventId: d.eventId,
		ts: d.ts,
		role: d.role,
		...(d.from ? { from: d.from } : {}),
		snippet: snip.text,
		marks: snip.marks,
		cursor: d.cursor,
		score: s,
	};
}

const ROLES: ReadonlySet<string> = new Set([
	"user",
	"agent",
	"peer",
	"tool",
	"system",
]);

/** A peer's hit, checked field by field, its agent id made a pool address. */
function cleanHit(
	raw: unknown,
	machineId: string,
	requested?: string,
): MessageHit | null {
	if (!raw || typeof raw !== "object") return null;
	const h = raw as Record<string, unknown>;
	if (
		typeof h.agentId !== "string" ||
		(requested !== undefined && h.agentId !== requested) ||
		(h.agentId.includes("/") && !(requested && isLocalSubagentId(h.agentId)))
	)
		return null;
	if (typeof h.eventId !== "string" || typeof h.snippet !== "string")
		return null;
	const role = typeof h.role === "string" && ROLES.has(h.role) ? h.role : null;
	if (!role) return null;
	const text = h.snippet.slice(0, 1000);
	const marks = Array.isArray(h.marks)
		? h.marks
				.filter(
					(m): m is [number, number] =>
						Array.isArray(m) &&
						Number.isInteger(m[0]) &&
						Number.isInteger(m[1]) &&
						m[0] >= 0 &&
						m[0] < m[1] &&
						m[1] <= text.length,
				)
				.slice(0, 50)
				.map((m) => [m[0], m[1]] as [number, number])
		: [];
	return {
		agentId: `${machineId}/${h.agentId}`,
		eventId: h.eventId.slice(0, 500),
		ts: Number(h.ts) || 0,
		role: role as MessageHit["role"],
		...(typeof h.from === "string" ? { from: h.from.slice(0, 200) } : {}),
		snippet: text,
		marks,
		cursor: typeof h.cursor === "string" ? h.cursor.slice(0, 2000) : null,
		score: Math.min(Number(h.score) || 0, 10),
	};
}
