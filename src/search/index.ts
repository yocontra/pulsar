import type { DatabaseSync } from "node:sqlite";
import type { MessageHitRole } from "../http/wire.ts";
import { debugLog } from "../log.ts";
import { ftsExpression, matches, type Query, words } from "./text.ts";

export type DocRole = MessageHitRole;

export interface Doc {
	agentId: string;
	eventId: string;
	ts: number;
	role: DocRole;
	from: string | null;
	text: string;
	cursor: string | null;
}

export interface FoundDoc extends Doc {
	id: number;
}

export interface IndexState {
	path: string | null;
	top: number;
}

export interface PollHead {
	last: string | null;
	older: string | null;
}
export interface PollProgress {
	covered: PollHead | null;
	scan: {
		head: PollHead;
		cursor: string;
		cycleAnchor: string;
		cycleLength: number;
		cyclePower: number;
	} | null;
}
export const INDEX_VERSION = 3;
const DELETE_CHUNK = 100;
export const CANDIDATES = 300;
export const RECENT = 10_000;

interface Indexed {
	text: string;
	agentId: string;
}

interface Engine {
	readonly kind: "fts5" | "memory";
	put(id: number, row: Indexed, old: Indexed | null): void;
	drop(id: number, row: Indexed): void;
	reset(): void;
	find(query: Query, agentId: string | null): number[];
}

export function hasFts5(db: DatabaseSync): boolean {
	try {
		db.exec(
			"CREATE VIRTUAL TABLE IF NOT EXISTS temp.pulsar_fts_probe USING fts5(x)",
		);
		db.exec("DROP TABLE IF EXISTS temp.pulsar_fts_probe");
		return true;
	} catch {
		return false;
	}
}

type Row = Record<string, string | number | null>;

function agentPhrase(agentId: string): string {
	return `"${words(agentId).join(" ").replaceAll('"', '""')}"`;
}

// The index holds folded words, the same form the query terms have. The raw
// text would go through the tokenizer only, which keeps marks that fold()
// removes ("файл" against "фаил"), so such words would never match.
const folded = (text: string) => words(text).join(" ");
const REBUILD_CHUNK = 500;

class FtsEngine implements Engine {
	readonly kind = "fts5" as const;
	private readonly db: DatabaseSync;

	constructor(db: DatabaseSync) {
		this.db = db;
		let existed = Boolean(
			db
				.prepare(
					"SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'search_fts'",
				)
				.get(),
		);
		// Older tables read the raw text from search_docs: drop them, so the index
		// is built again from folded text.
		if (
			existed &&
			(!(db.prepare("PRAGMA table_info(search_fts)").all() as Row[]).some(
				(c) => c.name === "agent_id",
			) ||
				/content\s*=\s*'search_docs'/.test(
					String(
						(
							db
								.prepare(
									"SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'search_fts'",
								)
								.get() as Row
						).sql,
					),
				))
		) {
			// The flag stays until the rebuild is done, so a stop in between
			// repeats it on the next start.
			db.exec(
				"INSERT OR REPLACE INTO meta (key, value) VALUES ('search_fts_stale', '1')",
			);
			db.exec("DROP TABLE search_fts");
			existed = false;
		}
		db.exec(
			"CREATE VIRTUAL TABLE IF NOT EXISTS search_fts USING fts5(text, agent_id, content='', tokenize='unicode61 remove_diacritics 2')",
		);
		const stale = db
			.prepare("SELECT value FROM meta WHERE key = 'search_fts_stale'")
			.get() as Row | undefined;
		if (!existed || stale) {
			this.rebuild();
			db.exec("DELETE FROM meta WHERE key = 'search_fts_stale'");
		}
	}

	private rebuild() {
		this.db.exec("SAVEPOINT search_rebuild");
		try {
			this.reset();
			const page = this.db.prepare(
				"SELECT id, text, agent_id FROM search_docs WHERE id > ? ORDER BY id LIMIT ?",
			);
			const add = this.db.prepare(
				"INSERT INTO search_fts (rowid, text, agent_id) VALUES (?, ?, ?)",
			);
			for (let after = 0; ; ) {
				const rows = page.all(after, REBUILD_CHUNK) as Row[];
				for (const r of rows)
					add.run(Number(r.id), folded(String(r.text)), String(r.agent_id));
				if (rows.length < REBUILD_CHUNK) break;
				after = Number(rows[rows.length - 1]!.id);
			}
			this.db.exec("RELEASE search_rebuild");
		} catch (e) {
			this.db.exec("ROLLBACK TO search_rebuild");
			this.db.exec("RELEASE search_rebuild");
			throw e;
		}
	}

	put(id: number, row: Indexed, old: Indexed | null) {
		if (old !== null) this.drop(id, old);
		this.db
			.prepare(
				"INSERT INTO search_fts (rowid, text, agent_id) VALUES (?, ?, ?)",
			)
			.run(id, folded(row.text), row.agentId);
	}

	drop(id: number, row: Indexed) {
		this.db
			.prepare(
				"INSERT INTO search_fts (search_fts, rowid, text, agent_id) VALUES ('delete', ?, ?, ?)",
			)
			.run(id, folded(row.text), row.agentId);
	}

	reset() {
		this.db.exec("INSERT INTO search_fts (search_fts) VALUES ('delete-all')");
	}

	find(query: Query, agentId: string | null): number[] {
		const terms = `text : (${ftsExpression(query)})`;
		const match = agentId
			? `agent_id : ${agentPhrase(agentId)} AND ${terms}`
			: terms;
		return (
			this.db
				.prepare(
					"SELECT rowid FROM search_fts WHERE search_fts MATCH ? ORDER BY rowid DESC LIMIT ?",
				)
				.all(match, RECENT) as Row[]
		).map((r) => Number(r.rowid));
	}
}

const agentKey = (agentId: string) => `\u0000${agentId}`;

class MemoryEngine implements Engine {
	readonly kind = "memory" as const;
	private readonly db: DatabaseSync;
	private postings = new Map<string, Set<number>>();
	private marked = false;
	private generation = 0;

	constructor(db: DatabaseSync) {
		this.db = db;
		setImmediate(() => void this.load());
	}

	private async load() {
		const gen = this.generation;
		let after = 0;
		for (;;) {
			if (gen !== this.generation) return;
			let rows: Row[];
			try {
				rows = this.db
					.prepare(
						"SELECT id, text, agent_id FROM search_docs WHERE id > ? ORDER BY id LIMIT 250",
					)
					.all(after) as Row[];
			} catch {
				return;
			}
			if (rows.length === 0) return;
			for (const r of rows)
				this.add(this.postings, Number(r.id), {
					text: String(r.text),
					agentId: String(r.agent_id),
				});
			after = Number(rows[rows.length - 1]!.id);
			await new Promise<void>((r) => setImmediate(r));
		}
	}

	private markStale() {
		if (this.marked) return;
		this.marked = true;
		this.db
			.prepare(
				"INSERT OR REPLACE INTO meta (key, value) VALUES ('search_fts_stale', '1')",
			)
			.run();
	}

	private keys(row: Indexed): Set<string> {
		const keys = new Set(words(row.text));
		keys.add(agentKey(row.agentId));
		return keys;
	}

	private add(map: Map<string, Set<number>>, id: number, row: Indexed) {
		for (const k of this.keys(row)) {
			const set = map.get(k);
			if (set) set.add(id);
			else map.set(k, new Set([id]));
		}
	}

	put(id: number, row: Indexed, old: Indexed | null) {
		this.markStale();
		if (old !== null) this.remove(id, old);
		this.add(this.postings, id, row);
	}

	drop(id: number, row: Indexed) {
		this.markStale();
		this.remove(id, row);
	}

	reset() {
		this.markStale();
		this.generation++;
		this.postings = new Map();
	}

	private remove(id: number, row: Indexed) {
		for (const k of this.keys(row)) {
			const set = this.postings.get(k);
			set?.delete(id);
			if (set?.size === 0) this.postings.delete(k);
		}
	}

	find(query: Query, agentId: string | null): number[] {
		const map = this.postings;
		const last = query.terms.length - 1;
		const sets = query.terms.map((t, i) => {
			if (!(query.prefix && i === last)) return map.get(t) ?? new Set<number>();
			const union = new Set<number>();
			for (const [w, set] of map)
				if (w.startsWith(t)) for (const id of set) union.add(id);
			return union;
		});
		if (agentId) sets.push(map.get(agentKey(agentId)) ?? new Set<number>());
		let ids: Set<number> | null = null;
		for (const set of sets.sort((a, b) => a.size - b.size)) {
			if (!ids) ids = new Set(set);
			else for (const id of ids) if (!set.has(id)) ids.delete(id);
			if (ids.size === 0) return [];
		}
		return [...(ids ?? [])].sort((a, b) => b - a).slice(0, RECENT);
	}
}

function toDoc(r: Row): FoundDoc {
	return {
		id: Number(r.id),
		agentId: String(r.agent_id),
		eventId: String(r.event_id),
		ts: Number(r.ts),
		role: String(r.role) as DocRole,
		from: (r.sender as string | null) ?? null,
		text: String(r.text),
		cursor: (r.cursor as string | null) ?? null,
	};
}

export class MessageIndex {
	private readonly db: DatabaseSync;
	private readonly engine: Engine;

	constructor(db: DatabaseSync, opts: { engine?: "fts5" | "memory" } = {}) {
		this.db = db;
		const want = opts.engine ?? (hasFts5(db) ? "fts5" : "memory");
		let engine: Engine;
		try {
			engine = want === "fts5" ? new FtsEngine(db) : new MemoryEngine(db);
		} catch (e) {
			debugLog(`search: FTS5 unavailable (${(e as Error).message})`);
			engine = new MemoryEngine(db);
		}
		this.engine = engine;
		const stored = db
			.prepare("SELECT value FROM meta WHERE key = 'search_index_version'")
			.get() as Row | undefined;
		if (stored?.value !== String(INDEX_VERSION)) {
			this.clear();
			db.prepare(
				"INSERT OR REPLACE INTO meta (key, value) VALUES ('search_index_version', ?)",
			).run(String(INDEX_VERSION));
		}
	}

	get kind(): "fts5" | "memory" {
		return this.engine.kind;
	}

	upsert(docs: Doc[]) {
		if (docs.length === 0) return;
		const get = this.db.prepare(
			"SELECT id, text, cursor, ts, role, sender FROM search_docs WHERE agent_id = ? AND event_id = ?",
		);
		const insert = this.db.prepare(
			"INSERT INTO search_docs (agent_id, event_id, ts, role, sender, text, cursor) VALUES (?, ?, ?, ?, ?, ?, ?)",
		);
		const update = this.db.prepare(
			"UPDATE search_docs SET ts = ?, role = ?, sender = ?, text = ?, cursor = ? WHERE id = ?",
		);
		this.tx(() => {
			for (const d of docs) {
				const old = get.get(d.agentId, d.eventId) as Row | undefined;
				if (!old) {
					const r = insert.run(
						d.agentId,
						d.eventId,
						d.ts,
						d.role,
						d.from,
						d.text,
						d.cursor,
					);
					this.engine.put(
						Number(r.lastInsertRowid),
						{ text: d.text, agentId: d.agentId },
						null,
					);
					continue;
				}
				const cursor = d.cursor ?? (old.cursor as string | null);
				if (
					old.text === d.text &&
					old.cursor === cursor &&
					old.ts === d.ts &&
					old.role === d.role &&
					old.sender === d.from
				)
					continue;
				update.run(d.ts, d.role, d.from, d.text, cursor, Number(old.id));
				if (old.text !== d.text)
					this.engine.put(
						Number(old.id),
						{ text: d.text, agentId: d.agentId },
						{ text: String(old.text), agentId: d.agentId },
					);
			}
		});
	}

	find(
		query: Query,
		opts: { agentId?: string | null; limit?: number } = {},
	): FoundDoc[] {
		const agentId = opts.agentId ?? null;
		const ids = this.engine.find(query, agentId);
		if (ids.length === 0) return [];
		const rows = this.db
			.prepare(
				`SELECT * FROM search_docs WHERE id IN (
					SELECT id FROM search_docs WHERE id IN (SELECT value FROM json_each(?))${agentId ? " AND agent_id = ?" : ""}
					ORDER BY ts DESC LIMIT ?)`,
			)
			.all(
				JSON.stringify(ids),
				...(agentId ? [agentId] : []),
				opts.limit ?? CANDIDATES,
			) as Row[];
		return rows
			.map(toDoc)
			.filter((d) => matches(query, d.text))
			.sort((a, b) => b.ts - a.ts);
	}

	private dropRows(rows: Row[], fixedAgentId?: string) {
		this.tx(() => {
			const del = this.db.prepare("DELETE FROM search_docs WHERE id = ?");
			for (const r of rows) {
				this.engine.drop(Number(r.id), {
					text: String(r.text),
					agentId: fixedAgentId ?? String(r.agent_id),
				});
				del.run(Number(r.id));
			}
		});
	}

	private async deleteWhere(
		where: string,
		...args: (string | number)[]
	): Promise<number> {
		let n = 0;
		for (;;) {
			const rows = this.db
				.prepare(
					`SELECT id, text, agent_id FROM search_docs WHERE ${where} LIMIT ${DELETE_CHUNK}`,
				)
				.all(...args) as Row[];
			if (rows.length === 0) return n;
			this.dropRows(rows);
			n += rows.length;
			await new Promise<void>((r) => setImmediate(r));
		}
	}

	async forgetAgent(agentId: string): Promise<number> {
		this.db.prepare("DELETE FROM search_state WHERE agent_id = ?").run(agentId);
		return this.deleteWhere("agent_id = ?", agentId);
	}

	removeAbsent(agentId: string, ids: string[]) {
		return this.deleteWhere(
			"agent_id=? AND event_id NOT IN (SELECT value FROM json_each(?))",
			agentId,
			JSON.stringify(ids),
		);
	}

	prune(cutoff: number): Promise<number> {
		return this.deleteWhere("ts < ?", cutoff);
	}

	clear() {
		this.tx(() => {
			this.db.exec("DELETE FROM search_docs");
			this.db.exec("DELETE FROM search_state");
			this.engine.reset();
		});
	}

	count(agentId?: string): number {
		const r = (
			agentId
				? this.db
						.prepare("SELECT COUNT(*) n FROM search_docs WHERE agent_id = ?")
						.get(agentId)
				: this.db.prepare("SELECT COUNT(*) n FROM search_docs").get()
		) as Row;
		return Number(r.n);
	}

	state(agentId: string): IndexState | null {
		const r = this.db
			.prepare("SELECT path, top FROM search_state WHERE agent_id = ?")
			.get(agentId) as Row | undefined;
		return r
			? { path: (r.path as string | null) ?? null, top: Number(r.top) }
			: null;
	}

	pollProgress(agentId: string): PollProgress | null {
		const row = this.db
			.prepare("SELECT poll FROM search_state WHERE agent_id = ?")
			.get(agentId) as Row | undefined;
		return typeof row?.poll === "string"
			? (JSON.parse(row.poll) as PollProgress)
			: null;
	}
	savePollProgress(agentId: string, state: PollProgress) {
		this.db
			.prepare(`INSERT INTO search_state(agent_id,path,top,updated_at,poll) VALUES (?,NULL,0,?,?)
        ON CONFLICT(agent_id) DO UPDATE SET path=NULL,top=0,updated_at=excluded.updated_at,poll=excluded.poll`)
			.run(agentId, Date.now(), JSON.stringify(state));
	}
	removeEvents(agentId: string, ids: string[]) {
		if (!ids.length) return;
		const rows = this.db
			.prepare(
				"SELECT id,text FROM search_docs WHERE agent_id=? AND event_id IN (SELECT value FROM json_each(?))",
			)
			.all(agentId, JSON.stringify(ids)) as Row[];
		if (rows.length) this.dropRows(rows, agentId);
	}
	setState(agentId: string, s: IndexState) {
		this.db
			.prepare(
				`INSERT INTO search_state (agent_id, path, top, updated_at) VALUES (?, ?, ?, ?)
				 ON CONFLICT(agent_id) DO UPDATE SET path = excluded.path, top = excluded.top, poll = NULL, updated_at = excluded.updated_at`,
			)
			.run(agentId, s.path, s.top, Date.now());
	}

	private tx(fn: () => void) {
		this.db.exec("SAVEPOINT search_write");
		try {
			fn();
			this.db.exec("RELEASE search_write");
		} catch (e) {
			this.db.exec("ROLLBACK TO search_write");
			this.db.exec("RELEASE search_write");
			throw e;
		}
	}
}
