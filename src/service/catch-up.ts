import type { CatchUpItem, TurnSummary } from "../http/wire.ts";
import { fail, RpcError } from "../rpc.ts";
import type { Store } from "../store.ts";
import type { TranscriptEvent } from "../transcripts/types.ts";
import { type Agent, isFolderGuess } from "../types.ts";
import type { Principal } from "./caller.ts";
import type { InboxStateService } from "./inbox-state.ts";
import { isLocalSubagentId, splitAddress } from "./pool.ts";
import { archiveAddress } from "./session-history.ts";
import type { Transcripts } from "./transcripts.ts";
import { startsTurn, summarizeTurn } from "./turn-summary.ts";

const REFRESH_MS = 60_000;
// A poll source has no revision to compare.
const POLL_REFRESH_MS = 30 * 60_000;
const UNKNOWN_SETTLE_MS = 5_000;
const SEED_BATCH = 64;
const SCAN_PAGES = 3;

type Anchor = {
	at: number;
	resultAt?: number;
	turnId?: string;
	event?: string;
};
type Candidate = Pick<
	Agent,
	"id" | "machine" | "name" | "project" | "status"
> & { current?: Agent };
type Scan = {
	cursor: string | null;
	floor: Anchor;
	head?: Anchor;
	carry?: TurnSummary;
	skip: boolean;
	seen: string[];
};
type Checkpoint = {
	covered?: Anchor;
	scan?: Scan;
	incomplete?: true;
};

function sameTurn(anchor: Anchor, turn: TurnSummary) {
	return Boolean(
		(anchor.turnId && anchor.turnId === turn.turnId) ||
			(anchor.event && anchor.event === turn.event) ||
			(!anchor.turnId &&
				!anchor.event &&
				(anchor.resultAt ?? anchor.at) === turn.resultAt),
	);
}

function joinTurn(older: TurnSummary, newer?: TurnSummary): TurnSummary {
	if (!newer) return older;
	const result =
		newer.error || (!older.error && newer.resultAt !== undefined)
			? newer
			: older;
	const files = Math.max(older.files ?? 0, newer.files ?? 0);
	return {
		...result,
		turnId: older.turnId ?? newer.turnId,
		startedAt: older.startedAt ?? newer.startedAt,
		...(files ? { files } : {}),
	};
}

export function catchUpConversation(agent: Agent): string {
	const remote = splitAddress(agent.id);
	if (remote)
		return agent.meta.catchUpConversation
			? `${remote.machineId}/${agent.meta.catchUpConversation}`
			: agent.id;
	return isLocalSubagentId(agent.id)
		? agent.id
		: (archiveAddress(agent) ?? agent.id);
}

type Source = Pick<Transcripts, "page" | "source">;
type Settled = { at: number; revision?: string };

type StoredTurn = CatchUpItem & { resultAt?: number };

const parseTurn = (v: unknown) => JSON.parse(String(v)) as StoredTurn;

export class CatchUp {
	private seeding: Promise<void> | null = null;
	private readonly refreshed = new Map<string, number>();
	// Finished conversations whose last scan read everything. Kept in memory, so
	// each process scans every conversation at least once.
	private readonly settled = new Map<string, Settled>();
	private readonly starts = new Map<string, Settled>();
	private readonly unavailable = new Map<string, string>();
	private readonly store: Store;
	private readonly now: () => number;
	private inboxState?: InboxStateService;

	constructor(store: Store, now = Date.now, inboxState?: InboxStateService) {
		this.store = store;
		this.now = now;
		this.inboxState = inboxState;
		store.db.exec(`
			CREATE TABLE IF NOT EXISTS catch_up_turn (
				agent TEXT NOT NULL, at INTEGER NOT NULL, value TEXT NOT NULL,
				PRIMARY KEY (agent, at)
			);
			CREATE INDEX IF NOT EXISTS catch_up_prompt
				ON catch_up_turn(agent, json_extract(value, '$.turnId'));
			CREATE INDEX IF NOT EXISTS catch_up_event
				ON catch_up_turn(agent, json_extract(value, '$.event'));
			CREATE TABLE IF NOT EXISTS catch_up_checkpoint (
				agent TEXT PRIMARY KEY, machine TEXT NOT NULL, state TEXT NOT NULL,
				barrier INTEGER
			);
			CREATE TABLE IF NOT EXISTS catch_up_read (
				login TEXT NOT NULL, agent TEXT NOT NULL, at INTEGER NOT NULL,
				PRIMARY KEY (login, agent)
			);
			CREATE TABLE IF NOT EXISTS catch_up_shown (
				login TEXT NOT NULL, agent TEXT NOT NULL, at INTEGER NOT NULL,
				PRIMARY KEY (login, agent)
			);
		`);
	}

	get loading() {
		return this.seeding !== null;
	}

	record(
		agent: Agent,
		at: number,
		summary: TurnSummary,
		failed = false,
		conversation?: string,
	) {
		const id = conversation ?? catchUpConversation(agent);
		this.unsettle(id);
		this.save(agent, id, at, summary, failed, false);
	}

	private unsettle(id: string) {
		this.settled.delete(id);
		this.starts.delete(id);
	}

	private save(
		agent: Candidate,
		id: string,
		at: number,
		summary: TurnSummary,
		failed: boolean,
		seeded: boolean,
	) {
		if (!summary.error && !summary.text && !summary.files && !failed) return;
		const matching = this.store.one(
			`SELECT at, value FROM catch_up_turn WHERE agent=? AND (
				json_extract(value, '$.turnId')=? OR json_extract(value, '$.event')=?
			) ORDER BY at LIMIT 1`,
			id,
			summary.turnId ?? null,
			summary.event ?? null,
		);
		const base = Math.max(0, Math.trunc(summary.resultAt || at));
		let position = matching ? Number(matching.at) : base;
		if (!matching && (summary.turnId || summary.event))
			while (
				this.store.one(
					"SELECT 1 FROM catch_up_turn WHERE agent=? AND at=?",
					id,
					position,
				)
			)
				position++;
		const prior = matching ? parseTurn(matching.value) : undefined;
		const item: StoredTurn =
			seeded && prior
				? {
						...prior,
						turnId: prior.turnId ?? summary.turnId,
						event: prior.event ?? summary.event,
						failed: prior.failed || failed || undefined,
						resultAt: prior.resultAt ?? base,
					}
				: {
						id,
						at: position,
						name: agent.name,
						machine: agent.machine ?? "",
						project: agent.project,
						text:
							summary.error ||
							summary.text ||
							(failed ? "Turn failed" : prior?.text || "Files changed"),
						files: summary.files ?? prior?.files ?? 0,
						event: summary.event ?? prior?.event,
						turnId: summary.turnId ?? prior?.turnId,
						failed: failed || Boolean(summary.error) || prior?.failed,
						resultAt: prior?.resultAt ?? base,
					};
		if (seeded && prior && JSON.stringify(prior) === JSON.stringify(item))
			return position;
		this.store.run(
			"INSERT OR REPLACE INTO catch_up_turn VALUES (?, ?, ?)",
			id,
			position,
			JSON.stringify(item),
		);
		return position;
	}

	private checkpoint(id: string): Checkpoint {
		const row = this.store.one(
			"SELECT state FROM catch_up_checkpoint WHERE agent=?",
			id,
		);
		return row ? (JSON.parse(String(row.state)) as Checkpoint) : {};
	}

	private writeCheckpoint(id: string, agent: Candidate, state: Checkpoint) {
		this.store.run(
			`INSERT INTO catch_up_checkpoint VALUES (?,?,?,?)
			ON CONFLICT(agent) DO UPDATE SET machine=excluded.machine,
				state=excluded.state, barrier=excluded.barrier`,
			id,
			agent.machine ?? "",
			JSON.stringify(state),
			state.scan?.floor.at ?? null,
		);
	}

	async seed(agents: Agent[], transcripts: Source, as: Principal) {
		if (this.seeding) return this.seeding;
		const now = this.now();
		const candidates = new Map<string, Candidate>();
		for (const agent of agents) {
			if (isFolderGuess(agent)) continue;
			const id = catchUpConversation(agent);
			const prior = candidates.get(id);
			if (!prior || (prior.status === "gone" && agent.status !== "gone"))
				candidates.set(id, { ...agent, current: agent });
		}
		for (const row of this.store.all(
			`SELECT c.agent, c.machine,
				(SELECT value FROM catch_up_turn t WHERE t.agent=c.agent ORDER BY t.at DESC LIMIT 1) AS item
			FROM catch_up_checkpoint c WHERE json_extract(c.state, '$.covered') IS NOT NULL
			ORDER BY (c.barrier IS NULL), c.rowid DESC`,
		)) {
			const id = String(row.agent);
			if (candidates.has(id) || !row.item) continue;
			const item = parseTurn(row.item);
			candidates.set(id, {
				id,
				name: item.name,
				machine: String(row.machine),
				project: item.project,
				status: "gone",
			});
		}
		const due = [...candidates].filter(([id, agent]) => {
			if (agent.status !== "gone") this.unsettle(id);
			const settled = this.settled.get(id);
			if (settled && !settled.revision && now - settled.at < POLL_REFRESH_MS)
				return false;
			return now - (this.refreshed.get(id) ?? -Infinity) >= REFRESH_MS;
		});
		if (!due.length) return;
		const pending = due.slice(0, SEED_BATCH);
		const worker = async () => {
			for (let entry = pending.pop(); entry; entry = pending.pop()) {
				const [id, agent] = entry;
				const status = await this.scan(agent, id, transcripts, as, now);
				if (status !== "more") {
					this.starts.delete(id);
					this.refreshed.delete(id);
					this.refreshed.set(id, this.now());
					if (this.refreshed.size > 10_000) {
						const oldest = this.refreshed.keys().next().value!;
						this.refreshed.delete(oldest);
						this.settled.delete(oldest);
					}
				}
			}
		};
		this.seeding = Promise.all([worker(), worker(), worker()])
			.then(() => undefined)
			.finally(() => {
				this.seeding = null;
			});
		return this.seeding;
	}

	private async scan(
		agent: Candidate,
		id: string,
		transcripts: Source,
		as: Principal,
		now: number,
	): Promise<"done" | "more"> {
		const target = splitAddress(agent.id) ? id : agent.id;
		const state = this.checkpoint(id);
		if (agent.status === "gone") {
			const source = await transcripts.source(target, true).catch(() => null);
			const revision = source?.kind === "file" ? source.revision : undefined;
			if (revision && this.settled.get(id)?.revision === revision)
				return "done";
			// A scan can take more than one call. Only the state from before its
			// first page shows that it read everything, and a scan that began while
			// the agent was busy left out the newest turn.
			if (!state.scan || (state.scan.cursor === null && !state.scan.skip)) {
				if (source) this.starts.set(id, { at: now, revision });
				else this.starts.delete(id);
			}
		}
		this.settled.delete(id);
		const firstKnown = state.covered
			? undefined
			: this.store.one(
					"SELECT value FROM catch_up_turn WHERE agent=? ORDER BY at LIMIT 1",
					id,
				);
		const first = firstKnown ? parseTurn(firstKnown.value) : null;
		const floor =
			state.covered ??
			(first && {
				at: first.at,
				resultAt: first.resultAt,
				turnId: first.turnId,
				event: first.event,
			});
		const scan = state.scan ?? {
			cursor: null,
			floor: floor ?? { at: Number.MAX_SAFE_INTEGER },
			skip: agent.status === "busy",
			seen: [],
		};
		if (floor && !state.scan)
			this.writeCheckpoint(id, agent, { ...state, scan });
		try {
			for (let i = 0; i < SCAN_PAGES; i++) {
				const page = await transcripts.page(target, scan.cursor, as);
				if (agent.current && catchUpConversation(agent.current) !== id)
					return "done";
				if (!page.available) {
					if (floor) this.unavailable.set(id, agent.machine ?? "");
					return "done";
				}
				this.unavailable.delete(id);
				const events = page.events;
				let end = events.length;
				let matched = false;
				for (let start = end - 1; start >= 0; start--) {
					if (!startsTurn(events[start]!)) continue;
					const turn = joinTurn(
						summarizeTurn(events.slice(start, end)),
						scan.carry,
					);
					const excluded = scan.skip;
					scan.skip = false;
					scan.carry = undefined;
					end = start;
					if (floor && sameTurn(floor, turn)) matched = true;
					const at = turn.resultAt;
					if (
						!excluded &&
						at !== undefined &&
						(turn.text || turn.error || turn.files) &&
						(floor
							? at >= (floor.resultAt ?? floor.at) || matched
							: !scan.head) &&
						(agent.status !== "unknown" || now - at >= UNKNOWN_SETTLE_MS)
					) {
						const position = this.save(
							agent,
							id,
							at,
							turn,
							Boolean(turn.error),
							true,
						);
						if (position !== undefined)
							scan.head ??= {
								at: position,
								resultAt: at,
								event: turn.event,
								turnId: turn.turnId,
							};
					}
					if (matched || (!floor && scan.head)) break;
				}
				if (!matched && end && !scan.skip)
					scan.carry = joinTurn(
						summarizeTurn(events.slice(0, end)),
						scan.carry,
					);
				if (matched || !page.cursor || (!floor && scan.head)) {
					const last = scan.carry;
					if (
						!floor &&
						!scan.head &&
						last?.resultAt !== undefined &&
						(last.text || last.error || last.files) &&
						(agent.status !== "unknown" ||
							now - last.resultAt >= UNKNOWN_SETTLE_MS)
					) {
						this.save(
							agent,
							id,
							last.resultAt,
							last,
							Boolean(last.error),
							true,
						);
						scan.head = {
							at: last.resultAt,
							turnId: last.turnId,
							event: last.event,
						};
					}
					const covered = scan.head ?? state.covered;
					const newer =
						covered &&
						this.store.one(
							"SELECT 1 FROM catch_up_turn WHERE agent=? AND at>? LIMIT 1",
							id,
							covered.at,
						);
					const next =
						newer &&
						covered &&
						covered.at > (floor?.at ?? -1) &&
						!(scan.skip || agent.status === "busy")
							? { cursor: null, floor: covered, skip: false, seen: [] }
							: undefined;
					this.writeCheckpoint(id, agent, {
						covered,
						scan: next,
						...((state.incomplete || (floor && !matched)) && {
							incomplete: true,
						}),
					});
					const start = this.starts.get(id);
					if (start && !next) this.settled.set(id, start);
					return next ? "more" : "done";
				}
				if (scan.seen.includes(page.cursor) || scan.cursor === page.cursor)
					fail("bad_cursor", "Transcript cursor repeated");
				scan.seen = [...scan.seen.slice(-15), page.cursor];
				scan.cursor = page.cursor;
				this.writeCheckpoint(id, agent, { ...state, scan });
			}
			return "more";
		} catch (error) {
			this.unavailable.set(id, agent.machine ?? "");
			if (error instanceof RpcError && error.code === "bad_cursor")
				this.writeCheckpoint(id, agent, {
					...state,
					scan: {
						cursor: null,
						floor: scan.floor,
						skip: agent.status === "busy",
						seen: [],
					},
				});
			return "done";
		}
	}

	get coverage() {
		const rows = this.store.all(
			`SELECT agent, machine, barrier, json_extract(state, '$.incomplete') AS incomplete
			FROM catch_up_checkpoint WHERE barrier IS NOT NULL OR json_extract(state, '$.incomplete')`,
		);
		return {
			recovering: rows.filter(
				(row) =>
					row.barrier !== null && !this.unavailable.has(String(row.agent)),
			).length,
			unavailable: [
				...new Set([
					...this.unavailable.values(),
					...rows
						.filter((row) => row.incomplete)
						.map((row) => String(row.machine)),
				]),
			].filter(Boolean),
		};
	}

	list(login: string): CatchUpItem[] {
		this.store.run(
			`DELETE FROM catch_up_shown WHERE login=? AND at<=(
				SELECT at FROM catch_up_read r WHERE r.login=catch_up_shown.login AND r.agent=catch_up_shown.agent
			)`,
			login,
		);
		this.store.run(
			`INSERT OR IGNORE INTO catch_up_shown
			SELECT ?,t.agent,CASE WHEN r.at IS NULL THEN MAX(t.at) ELSE MIN(t.at) END
			FROM catch_up_turn t LEFT JOIN catch_up_read r ON r.agent=t.agent AND r.login=?
			LEFT JOIN catch_up_checkpoint c ON c.agent=t.agent
			WHERE (r.at IS NULL OR t.at>r.at)
			AND (c.barrier IS NULL OR t.at<=c.barrier) GROUP BY t.agent`,
			login,
			login,
		);
		return this.store
			.all(
				`SELECT t.value FROM catch_up_shown s JOIN catch_up_turn t
				ON t.agent=s.agent AND t.at=s.at WHERE s.login=? ORDER BY t.at DESC,t.agent`,
				login,
			)
			.map((row) => {
				const { resultAt: _resultAt, ...item } = parseTurn(row.value);
				return item;
			})
			.filter((item) => {
				if (!this.inboxState) return true;
				const actor = login.startsWith("user:") ? login : `user:${login}`;
				const now = this.now();
				if (
					this.inboxState.isSnoozed(actor, `agent:${item.id}`, now) ||
					this.inboxState.isSnoozed(login, `agent:${item.id}`, now)
				)
					return false;
				return (
					this.inboxState.isFollowing(actor, `agent:${item.id}`, { now }) &&
					this.inboxState.isFollowing(login, `agent:${item.id}`, { now })
				);
			});
	}

	setInboxState(inboxState: InboxStateService): void {
		this.inboxState = inboxState;
	}

	async review(
		id: string,
		at: number,
		transcripts: Pick<Transcripts, "page">,
		as: Principal,
		signal?: AbortSignal,
	) {
		const row = this.store.one(
			"SELECT value FROM catch_up_turn WHERE agent=? AND at=?",
			id,
			at,
		);
		if (!row) return null;
		const { resultAt: _resultAt, ...item } = parseTurn(row.value);
		if (!item.event) return { item, events: null };
		const pages: TranscriptEvent[][] = [];
		const visited = new Set<string>();
		let cursor: string | null = null;
		for (let n = 0; n < 24; n++) {
			signal?.throwIfAborted();
			const page: Awaited<ReturnType<Transcripts["page"]>> | null =
				await transcripts.page(id, cursor, as).catch((error) => {
					if (error instanceof RpcError && error.code === "not_found")
						return null;
					throw error;
				});
			if (!page?.available) break;
			pages.unshift(page.events);
			const events = [...new Map(pages.flat().map((e) => [e.id, e])).values()];
			const result = item.event
				? events.findIndex((e) => e.id === item.event)
				: -1;
			const start = item.turnId
				? events.findIndex((e) => e.id === item.turnId && startsTurn(e))
				: result >= 0
					? events.findLastIndex((e, index) => index < result && startsTurn(e))
					: -1;
			if (start >= 0 && result > start) {
				const next = events.findIndex(
					(e, index) => index > start && startsTurn(e),
				);
				if (next >= 0 && result >= next) break;
				const end = result + 1;
				return {
					item,
					events: events.slice(start, end),
				};
			}
			if (!page.cursor || visited.has(page.cursor)) break;
			visited.add(page.cursor);
			cursor = page.cursor;
		}
		return { item, events: null };
	}

	/**
	 * Marks the turn and all earlier turns of the agent read. Returns the read
	 * position from before (null: nothing was read), which `unread` takes back.
	 */
	read(login: string, agent: string, at: number): number | null {
		return this.readTo(login, agent, at).prev;
	}

	/**
	 * As `read`. With `all`, also marks the later turns of the agent that the
	 * list can show: the list shows one turn of an agent at a time, so a
	 * "mark all read" that stops at the shown turn leaves the next one unread.
	 * `at` is the new read position, which `unread` needs.
	 */
	readTo(
		login: string,
		agent: string,
		at: number,
		all = false,
	): { prev: number | null; at: number } {
		const before = this.cursor(login, agent);
		if (all) {
			const last = this.store.one(
				`SELECT MAX(t.at) AS at FROM catch_up_turn t
				LEFT JOIN catch_up_checkpoint c ON c.agent=t.agent
				WHERE t.agent=? AND t.at>=? AND (c.barrier IS NULL OR t.at<=c.barrier)
				AND EXISTS (SELECT 1 FROM catch_up_turn WHERE agent=? AND at=?)`,
				agent,
				at,
				agent,
				at,
			);
			if (last?.at != null) at = Number(last.at);
		}
		this.store.run(
			`INSERT INTO catch_up_read
			SELECT ?,agent,at FROM catch_up_turn WHERE agent=? AND at=?
			ON CONFLICT(login,agent) DO UPDATE SET at=MAX(at,excluded.at)`,
			login,
			agent,
			at,
		);
		this.store.run(
			`DELETE FROM catch_up_shown WHERE login=? AND agent=?
			AND at<=(SELECT at FROM catch_up_read WHERE login=? AND agent=?)`,
			login,
			agent,
			login,
			agent,
		);
		return { prev: before, at };
	}

	private cursor(login: string, agent: string): number | null {
		const row = this.store.one(
			"SELECT at FROM catch_up_read WHERE login=? AND agent=?",
			login,
			agent,
		);
		return row ? Number(row.at) : null;
	}

	/**
	 * Undoes `read`: puts each read position back to `prev` and shows the turn
	 * again. An item is skipped when the position moved after that read (a
	 * read on another device stays). Returns how many items it restored.
	 */
	unread(
		login: string,
		items: readonly {
			id: string;
			at: number;
			prev: number | null;
			/** The turn to show again, when it is not the one at `at`. */
			shown?: number;
		}[],
	): number {
		let restored = 0;
		this.store.transaction(() => {
			for (const { id, at, prev, shown } of items) {
				if (this.cursor(login, id) !== at) continue;
				if (prev !== null && prev >= at) continue;
				if (prev === null)
					this.store.run(
						"DELETE FROM catch_up_read WHERE login=? AND agent=?",
						login,
						id,
					);
				else
					this.store.run(
						"UPDATE catch_up_read SET at=? WHERE login=? AND agent=?",
						prev,
						login,
						id,
					);
				this.store.run(
					`INSERT OR REPLACE INTO catch_up_shown
					SELECT ?,agent,at FROM catch_up_turn WHERE agent=? AND at=?`,
					login,
					id,
					shown ?? at,
				);
				restored++;
			}
		});
		return restored;
	}
}
