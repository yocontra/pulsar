import { lstat, open, readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import {
	ANTIGRAVITY_SESSION_ID,
	antigravityConversations,
} from "../harnesses/antigravity-ident.ts";
import { savedAntigravitySummary } from "../harnesses/antigravity-status.ts";
import { antigravityUsage } from "../harnesses/antigravity-usage.ts";
import { usageHarnesses } from "../harnesses/catalog.ts";
import {
	KIMI_CHILD,
	KIMI_SESSION,
	readKimiAgents,
} from "../harnesses/kimi-state.ts";
import type { LimitState } from "../http/wire.ts";
import { lazyCrypto } from "../lazy.ts";
import type { Store } from "../store.ts";
import { headAsync } from "../util.ts";
import { replaceAntigravityUsage } from "./antigravity.ts";
import { gooseUsagePath, scanGooseUsage } from "./goose.ts";
import { kimiUsageDir, kimiUsageLine } from "./kimi.ts";
import {
	type AntigravityUsageAnswer,
	antigravityUsageLimits,
	askAntigravityUsage,
	askOpencodeUsage,
	claudeStatePath,
	type OpencodeUsageAnswer,
	opencodeDbPath,
	opencodeGoLimits,
	readClaudeCached,
	readOpencodeLimits,
} from "./limit-sources.ts";
import { answeredKey, mergeLimits, saveLimits } from "./limits.ts";
import {
	isLocalProvider,
	localOnlyModels,
	type Providers,
	tagLocal,
} from "./local.ts";
import {
	type FileState,
	parseLine,
	type UsageHarness,
	type UsageRecord,
} from "./parse.ts";
import { priceFor, priceTable } from "./prices.ts";
import { qwenUsageDir, qwenUsageLine } from "./qwen.ts";
import { usageSources } from "./sources.ts";

/**
 * Where each harness keeps its session files (null: don't scan it), and
 * the two limit sources that are not session files (src/usage/limit-sources.ts).
 */
export type UsageRoots = Record<UsageHarness, string | null> & {
	/** Antigravity stores each conversation in a WAL-backed SQLite DB. */
	antigravity?: string | null;
	/** Goose's per-response native ledger. */
	gooseDb?: string | null;
	/** Qwen Code's monthly response ledger. */
	qwenUsage?: string | null;
	/** Kimi Code's saved sessions. */
	kimiSessions?: string | null;
	/** Claude Code's `.claude.json` (its cached `/usage` answer). */
	claudeState: string | null;
	/** OpenCode's database (OpenCode Go hard stops). */
	opencodeDb: string | null;
	/** Asks OpenCode's server for OpenCode Go's meters (null: never ask). */
	opencodeUsage: (() => Promise<OpencodeUsageAnswer>) | null;
	/** Asks `agy usage --json` for Antigravity quota limits (null: never ask). */
	antigravityUsage?: (() => Promise<AntigravityUsageAnswer>) | null;
};

/** The harnesses' own folders, read at call time (tests point HOME elsewhere). */
export function defaultRoots(): UsageRoots {
	return {
		...(Object.fromEntries(
			usageHarnesses.map((h) => [h, usageSources[h].root()]),
		) as Record<UsageHarness, string>),
		antigravity: antigravityConversations(),
		gooseDb: gooseUsagePath(),
		qwenUsage: qwenUsageDir(),
		kimiSessions: kimiUsageDir(),
		claudeState: claudeStatePath(),
		opencodeDb: opencodeDbPath(),
		opencodeUsage: askOpencodeUsage,
		antigravityUsage: askAntigravityUsage,
	};
}

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
/** Usage older than this is not read, and rows older than `KEEP_MS` are pruned. */
export const WINDOW_MS = 90 * DAY;
const KEEP_MS = 100 * DAY;
const CHUNK = 1 << 20;
/** Commit progress (rows + offset) at least this often in a long file. */
const COMMIT_BYTES = 32 << 20;
/** A single line longer than this is skipped (no usage line is near it). */
const MAX_LINE = 64 << 20;
/** The one-time limit backfill: files changed this recently, this much of each. */
const BACKFILL_MS = 8 * DAY;
const BACKFILL_BYTES = 256 * 1024;
const BACKFILL_CODEX_BYTES = 8 << 20;
const BACKFILL_KEY = "usage.limitsBackfilled";
/** Set once local-model rows stored before tagging have been retagged. */
const LOCAL_RETAG_KEY = "usage.localRetagged";
const DEFAULTS = priceTable({});
/** The last OpenCode `session_message` rowid read for limits. */
const OPENCODE_CURSOR_KEY = "usage.opencodeLimitCursor";
/** When OpenCode's server is asked next, and the wait after a failure. */
const OPENCODE_ASK_KEY = "usage.opencodeAsk";
/** OpenCode's server is asked for usage limits at most this often… */
const OPENCODE_ASK_MS = 5 * 60_000;
/** …and after failures, twice as long each time up to this. */
const OPENCODE_ASK_MAX_MS = 60 * 60_000;
const ANTIGRAVITY_ASK_KEY = "usage.antigravityAsk";
const ANTIGRAVITY_ASK_MS = 5 * 60_000;
const ANTIGRAVITY_ASK_MAX_MS = 60 * 60_000;

type FileHarness = UsageHarness | "qwen" | "kimi";

interface Found {
	path: string;
	harness: FileHarness;
	/** The session the file belongs to (a subagent's file: its parent's). */
	session: string;
	size: number;
	mtime: number;
	fileId?: string;
	kimiAgent?: string;
}

interface FileRow {
	offset: number;
	size: number;
	mtime: number;
	state: FileState;
}

type Row = Record<string, string | number | null>;

async function dir(path: string) {
	try {
		return await readdir(path, { withFileTypes: true });
	} catch {
		return [];
	}
}

/**
 * Reads session files incrementally into `usage_hourly`: each file's byte
 * offset and parser state are saved with the rows they produced, in one
 * transaction, so a re-scan only reads what was appended and never counts
 * a line twice. Provider message ids are counted once across all files.
 */
/** Read sizes, and a hook after each commit (tests: small chunks, a crash mid-file). */
export interface ScanTuning {
	chunkBytes?: number;
	commitBytes?: number;
	onCommit?: () => void;
}

export class UsageScanner {
	private readonly store: Store;
	private readonly roots: () => UsageRoots;
	private running: Promise<void> | null = null;
	/** When the last full scan finished (ms), null before the first. */
	scannedAt: number | null = null;
	/**
	 * Called once at the end of a scan that stored new lines (token rows, an
	 * agent's context, limit readings); not for a scan that found nothing new.
	 */
	onStored: (() => void) | null = null;
	/** Files committed by the running scan. */
	private stored = 0;
	/** Each harness's configured providers, read at the start of a scan. */
	private providers: Partial<Record<UsageHarness, Providers>> = {};
	/** The mtime of Claude Code's state file when last read. */
	private claudeStateMtime: number | null = null;

	private readonly chunk: number;
	private readonly commitBytes: number;
	private readonly onCommit: (() => void) | undefined;

	constructor(
		store: Store,
		roots: () => UsageRoots = defaultRoots,
		tuning: ScanTuning = {},
	) {
		this.store = store;
		this.roots = roots;
		this.chunk = tuning.chunkBytes ?? CHUNK;
		this.commitBytes = tuning.commitBytes ?? COMMIT_BYTES;
		this.onCommit = tuning.onCommit;
	}

	get scanning(): boolean {
		return this.running !== null;
	}

	/** One scan at a time; a call during a scan shares it. */
	scan(now = Date.now()): Promise<void> {
		this.running ??= this.scanOnce(now).finally(() => {
			this.running = null;
			// Also after a failed scan: what it committed before failing is stored.
			if (this.stored > 0) {
				this.stored = 0;
				this.onStored?.();
			}
		});
		return this.running;
	}

	private async scanOnce(now: number) {
		this.stored = 0;
		const since = now - WINDOW_MS;
		const roots = this.roots();
		this.providers = {};
		const found: Found[] = [];
		for (const h of usageHarnesses) {
			const root = roots[h];
			if (!root) continue;
			const source = usageSources[h];
			if (source.providers) this.providers[h] = await source.providers(root);
			if (h === "omp" && root === roots.pi) continue;
			const files = await this.find(h, root, since);
			if (h === "pi" && root === roots.omp) {
				// Both CLIs accept PI_CODING_AGENT_DIR. OMP prepends a title record to its session.
				for (const file of files) {
					const prefix = await headAsync(file.path, 512).catch(() => "");
					if (/^\s*\{\s*"type"\s*:\s*"title"/.test(prefix))
						file.harness = "omp";
				}
			}
			found.push(...files);
		}
		async function addLedger(
			path: string,
			harness: "qwen" | "kimi",
			session: string,
			kimiAgent?: string,
		) {
			const info = await lstat(path).catch(() => null);
			if (info?.isFile() && info.mtimeMs >= since)
				found.push({
					path,
					harness,
					session,
					size: info.size,
					mtime: info.mtimeMs,
					...(kimiAgent && { kimiAgent }),
					fileId: `${info.dev}:${info.ino}:${info.birthtimeMs}`,
				});
		}
		if (roots.qwenUsage) {
			for (const file of await dir(roots.qwenUsage)) {
				if (
					file.isFile() &&
					/^token-usage-\d{4}-(?:0[1-9]|1[0-2])\.jsonl$/.test(file.name)
				)
					await addLedger(join(roots.qwenUsage, file.name), "qwen", "");
			}
		}
		if (roots.kimiSessions) {
			for (const workspace of await dir(roots.kimiSessions)) {
				if (!workspace.isDirectory() || !workspace.name.startsWith("wd_"))
					continue;
				const directory = join(roots.kimiSessions, workspace.name);
				for (const session of await dir(directory)) {
					if (!session.isDirectory() || !KIMI_SESSION.test(session.name))
						continue;
					const home = join(directory, session.name),
						agents = join(home, "agents");
					if (!(await lstat(agents).catch(() => null))?.isDirectory()) continue;
					const entries = await dir(agents);
					if (
						entries.some(
							(entry) => entry.name === "main" && entry.isDirectory(),
						)
					)
						await addLedger(
							join(agents, "main", "wire.jsonl"),
							"kimi",
							session.name,
						);
					const children = entries.filter(
						(entry) => entry.isDirectory() && KIMI_CHILD.test(entry.name),
					);
					if (!children.length) continue;
					const owned = await readKimiAgents(home, session.name);
					for (const { name } of children)
						if (owned.has(name))
							await addLedger(
								join(agents, name, "wire.jsonl"),
								"kimi",
								`${session.name}/sub:${name}`,
								name,
							);
				}
			}
		}
		this.retagLocal();
		// Newest first: today's numbers show before the backlog is read.
		found.sort((a, b) => b.mtime - a.mtime);
		const known = this.knownFiles();
		await this.backfillLimits(found, known, now);
		for (const f of found) {
			const k = known.get(f.path);
			if (
				k &&
				!k.state.claudeContextReplay &&
				k.size === f.size &&
				k.mtime === f.mtime &&
				(!f.fileId || k.state.fileId === f.fileId) &&
				(f.harness !== "claude" || k.state.claudeIterations)
			)
				continue;
			await this.readFile(f, k, since);
		}
		if (roots.antigravity)
			await this.readAntigravity(roots.antigravity, known, since);
		if (roots.gooseDb)
			this.stored += await scanGooseUsage(
				this.store,
				roots.gooseDb,
				since,
			).catch(() => 0);
		await this.readOtherLimits(roots, now);
		this.prune(now);
		this.scannedAt = Date.now();
	}

	/**
	 * Once per database: rows pi and omp stored before local models were
	 * tagged get the tag when the harness config lists their model id only
	 * under local providers and no default price covers it. Re-reading the files instead would count
	 * nothing (their message ids are already seen).
	 */
	private retagLocal() {
		if (this.store.metaGet(LOCAL_RETAG_KEY)) return;
		const db = this.store.db;
		db.exec("BEGIN IMMEDIATE");
		try {
			const copy = db.prepare(`
INSERT INTO usage_hourly (hour, harness, model, project, session, input, cache_read, cache_write_5m, cache_write_1h, output, records)
SELECT hour, harness, ?, project, session, input, cache_read, cache_write_5m, cache_write_1h, output, records
FROM usage_hourly WHERE harness = ? AND model = ?
ON CONFLICT (hour, harness, model, project, session) DO UPDATE SET
	input = input + excluded.input,
	cache_read = cache_read + excluded.cache_read,
	cache_write_5m = cache_write_5m + excluded.cache_write_5m,
	cache_write_1h = cache_write_1h + excluded.cache_write_1h,
	output = output + excluded.output,
	records = records + excluded.records`);
			const drop = db.prepare(
				"DELETE FROM usage_hourly WHERE harness = ? AND model = ?",
			);
			for (const h of ["pi", "omp"] as const) {
				const ps = this.providers[h];
				if (!ps) continue;
				for (const model of localOnlyModels(ps)) {
					// An id a hosted API also sells is not retagged on the config's word.
					if (priceFor(model, DEFAULTS)) continue;
					copy.run(tagLocal(model), h, model);
					drop.run(h, model);
				}
			}
			this.store.metaSet(LOCAL_RETAG_KEY, String(Date.now()));
			db.exec("COMMIT");
		} catch (e) {
			db.exec("ROLLBACK");
			throw e;
		}
	}

	/** A record's model id, tagged when a local provider answered it. */
	private tag(rec: UsageRecord, harness: UsageHarness) {
		if (!rec.provider || harness === "claude") return;
		const ps = this.providers[harness] ?? new Map();
		if (isLocalProvider(rec.provider, rec.model, ps))
			rec.model = tagLocal(rec.model);
	}

	/**
	 * Once per database: limit readings for files read before Pulsar kept
	 * them (their offsets are already at the end, so a normal scan would
	 * show no limits until the harness writes again). Reads the last
	 * `BACKFILL_BYTES` before each recent file's saved offset for limit
	 * lines and answers only: no tokens are counted, no offset moves. The
	 * readings keep their own times, so old ones do not warn.
	 */
	private async backfillLimits(
		found: Found[],
		known: Map<string, FileRow>,
		now: number,
	) {
		if (this.store.metaGet(BACKFILL_KEY)) return;
		const batch = new Batch();
		for (const f of found) {
			if (f.harness === "qwen" || f.harness === "kimi") continue;
			const k = known.get(f.path);
			const end = Math.min(k?.offset ?? 0, f.size);
			if (end <= 0 || f.mtime < now - BACKFILL_MS) continue;
			// Codex writes its limits on every token count: read back until one
			// turns up (long tool output can hide it). The others: the tail only.
			const cap = f.harness === "codex" ? BACKFILL_CODEX_BYTES : BACKFILL_BYTES;
			const fh = await open(f.path, "r").catch(() => null);
			if (!fh) continue;
			try {
				let to = end;
				while (to > 0) {
					const from = Math.max(0, to - BACKFILL_BYTES, end - cap);
					const buf = Buffer.alloc(to - from);
					await fh.read(buf, 0, buf.length, from);
					// Whole lines only: the cut line is read with the next window.
					const cut = from > 0 ? buf.indexOf(10) + 1 : 0;
					if (from > 0 && cut === 0) break;
					let seen = 0;
					const onLimit = (l: LimitState) => {
						seen++;
						batch.onLimit(l);
					};
					for (const line of buf.subarray(cut).toString("utf8").split("\n")) {
						if (!line) continue;
						const rec = parseLine(f.harness, line, {}, onLimit);
						if (rec) batch.answer(rec, f.harness);
					}
					// Found one, or read as far back as allowed.
					if (f.harness !== "codex" || seen > 0 || from <= end - cap) break;
					to = from + cut;
				}
			} finally {
				await fh.close();
			}
		}
		const db = this.store.db;
		db.exec("BEGIN IMMEDIATE");
		try {
			if (batch.limits.size || batch.answered.size)
				saveLimits(this.store, batch.limits.values(), batch.answered);
			this.store.metaSet(BACKFILL_KEY, String(now));
			db.exec("COMMIT");
		} catch (e) {
			db.exec("ROLLBACK");
			throw e;
		}
	}

	/**
	 * Limit readings outside session files: Claude Code's cached `/usage`
	 * answer (when the file changed) and OpenCode's new hard stops and
	 * answers (from a rowid cursor in `meta`).
	 */
	private async readOtherLimits(roots: UsageRoots, now: number) {
		const batch = new Batch();
		if (roots.claudeState) {
			const r = await readClaudeCached(
				roots.claudeState,
				this.claudeStateMtime,
			);
			if (r) {
				this.claudeStateMtime = r.mtime;
				for (const l of r.limits) batch.onLimit(l);
			}
		}
		let cursor: number | null = null;
		let moved = false;
		if (roots.opencodeDb) {
			const saved = Number(this.store.metaGet(OPENCODE_CURSOR_KEY) ?? "NaN");
			const from = Number.isFinite(saved) ? saved : null;
			const r = readOpencodeLimits(roots.opencodeDb, from, now, BACKFILL_MS);
			for (const l of r.limits) batch.onLimit(l);
			for (const [k, t] of r.answered)
				if (t > (batch.answered.get(k) ?? 0)) batch.answered.set(k, t);
			cursor = r.cursor;
			moved = cursor !== null && cursor !== from;
		}
		if (roots.opencodeUsage) {
			const r = await this.askOpencode(roots.opencodeUsage, now);
			for (const l of r) batch.onLimit(l);
		}
		if (roots.antigravityUsage) {
			const r = await this.askAntigravity(roots.antigravityUsage, now);
			for (const l of r) batch.onLimit(l);
		}
		if (!batch.limits.size && !batch.answered.size && !moved) return;
		const db = this.store.db;
		db.exec("BEGIN IMMEDIATE");
		try {
			const changed = saveLimits(
				this.store,
				batch.limits.values(),
				batch.answered,
			);
			if (moved) this.store.metaSet(OPENCODE_CURSOR_KEY, String(cursor));
			db.exec("COMMIT");
			if (changed) this.stored++;
		} catch (e) {
			db.exec("ROLLBACK");
			throw e;
		}
	}

	/**
	 * OpenCode Go's meters from OpenCode's server, when due: every
	 * `OPENCODE_ASK_MS` after an answer, doubling after a failure or an
	 * answer without OpenCode Go (up to `OPENCODE_ASK_MAX_MS`). The next
	 * time is kept in `meta`, so a restart does not ask early. Not running:
	 * looked at again on the next scan.
	 */
	private async askOpencode(
		ask: () => Promise<OpencodeUsageAnswer>,
		now: number,
	): Promise<LimitState[]> {
		let next = 0;
		let wait = OPENCODE_ASK_MS;
		try {
			const v = JSON.parse(this.store.metaGet(OPENCODE_ASK_KEY) ?? "{}");
			if (Number.isFinite(v.next)) next = v.next;
			if (Number.isFinite(v.wait)) wait = v.wait;
		} catch {}
		if (now < next) return [];
		const started = Date.now();
		const a = await ask().catch(
			(): OpencodeUsageAnswer => ({ running: true, ok: false }),
		);
		if (!a.running) return [];
		// From when it answered (a slow answer does not shorten the gap).
		const at = now + (Date.now() - started);
		const limits = a.ok ? opencodeGoLimits(a.data, at) : [];
		if (limits.length) {
			next = at + OPENCODE_ASK_MS;
			wait = OPENCODE_ASK_MS;
		} else {
			next = at + wait;
			wait = Math.min(wait * 2, OPENCODE_ASK_MAX_MS);
		}
		this.store.metaSet(OPENCODE_ASK_KEY, JSON.stringify({ next, wait }));
		return limits;
	}

	private async askAntigravity(
		ask: () => Promise<AntigravityUsageAnswer>,
		now: number,
	): Promise<LimitState[]> {
		let next = 0;
		let wait = ANTIGRAVITY_ASK_MS;
		try {
			const v = JSON.parse(this.store.metaGet(ANTIGRAVITY_ASK_KEY) ?? "{}");
			if (Number.isFinite(v.next)) next = v.next;
			if (Number.isFinite(v.wait)) wait = v.wait;
		} catch {}
		if (now < next) return [];
		const started = Date.now();
		const a = await ask().catch(
			(): AntigravityUsageAnswer => ({ available: true, ok: false }),
		);
		if (!a.available) return [];
		const at = now + (Date.now() - started);
		const limits = a.ok ? antigravityUsageLimits(a.data, at) : [];
		if (limits.length) {
			next = at + ANTIGRAVITY_ASK_MS;
			wait = ANTIGRAVITY_ASK_MS;
		} else {
			next = at + wait;
			wait = Math.min(wait * 2, ANTIGRAVITY_ASK_MAX_MS);
		}
		this.store.metaSet(ANTIGRAVITY_ASK_KEY, JSON.stringify({ next, wait }));
		return limits;
	}

	private async find(
		harness: UsageHarness,
		root: string,
		since: number,
	): Promise<Found[]> {
		const out: Found[] = [];
		const add = async (path: string, session: string) => {
			try {
				const s = await stat(path);
				if (s.isFile() && s.mtimeMs >= since)
					out.push({
						path,
						harness,
						session,
						size: s.size,
						mtime: Math.floor(s.mtimeMs),
					});
			} catch {}
		};
		const jsonl = (n: string) => n.endsWith(".jsonl");
		const source = usageSources[harness];
		if (source.layout === "calendar") {
			// sessions/YYYY/MM/DD/rollout-….jsonl; whole days before `since` are skipped.
			const cutoff = new Date(since - DAY).toISOString().slice(0, 10);
			for (const y of await dir(root)) {
				if (!y.isDirectory()) continue;
				for (const m of await dir(join(root, y.name))) {
					if (!m.isDirectory()) continue;
					for (const d of await dir(join(root, y.name, m.name))) {
						if (!d.isDirectory()) continue;
						if (`${y.name}-${m.name}-${d.name}` < cutoff) continue;
						const day = join(root, y.name, m.name, d.name);
						for (const f of await dir(day))
							if (f.isFile() && jsonl(f.name))
								await add(join(day, f.name), source.session(f.name));
					}
				}
			}
			return out;
		}
		// Claude: projects/<folder>/<session>.jsonl and
		// <session>/subagents/agent-*.jsonl. pi/omp: sessions/<folder>/<time>_<id>.jsonl
		// and subagents under <time>_<id>/. Subagents count toward their parent.
		for (const folder of await dir(root)) {
			if (!folder.isDirectory()) continue;
			const fdir = join(root, folder.name);
			for (const e of await dir(fdir)) {
				if (e.isFile() && jsonl(e.name)) {
					await add(join(fdir, e.name), source.session(e.name));
					continue;
				}
				if (!e.isDirectory()) continue;
				const parent = source.session(e.name);
				const sub = join(fdir, e.name, source.children);
				for (const s of await dir(sub))
					if (s.isFile() && jsonl(s.name)) await add(join(sub, s.name), parent);
			}
		}
		return out;
	}

	private knownFiles(): Map<string, FileRow> {
		const rows = this.store.db
			.prepare("SELECT path, offset, size, mtime, state FROM usage_files")
			.all() as Row[];
		const out = new Map<string, FileRow>();
		for (const r of rows) out.set(String(r.path), fileRow(r));
		return out;
	}

	/** Reads `f` from its saved offset to its last complete line. */
	private async readFile(f: Found, known: FileRow | undefined, since: number) {
		let offset = known?.offset ?? 0;
		let state: FileState = known?.state ?? {};
		// Shorter than what was read: the file was replaced. Start over;
		// message ids already counted stay counted.
		if (offset > f.size || (f.fileId && state.fileId !== f.fileId)) {
			offset = 0;
			state = {};
		}
		// Replay Claude's original rows through its dedupe ledger once, adding
		// only advisor usage and corrected cache splits to existing aggregates.
		if (
			f.harness === "claude" &&
			(!state.claudeIterations || state.claudeContextReplay)
		) {
			const until = Math.max(offset, state.claudeReplayUntil ?? 0);
			state = {
				claudeIterations: true,
				...(until ? { claudeReplayUntil: until } : {}),
			};
			offset = 0;
		}
		if (f.fileId) state.fileId = f.fileId;
		const fh = await open(f.path, "r").catch(() => null);
		if (!fh) return;
		try {
			const buf = Buffer.alloc(this.chunk);
			let carry: Buffer[] = [];
			let carryLen = 0;
			let pos = offset;
			let batch = new Batch();
			let sinceCommit = 0;
			for (;;) {
				const chunkAt = pos;
				const { bytesRead } = await fh.read(buf, 0, this.chunk, pos);
				if (bytesRead === 0) break;
				pos += bytesRead;
				let start = 0;
				for (;;) {
					const nl = buf.indexOf(10, start);
					if (nl < 0 || nl >= bytesRead) break;
					const piece = buf.subarray(start, nl);
					let line = "";
					if (!carryLen) line = piece.toString("utf8");
					else if (carryLen + piece.length <= MAX_LINE)
						line = Buffer.concat([...carry, piece]).toString("utf8");
					carry = [];
					carryLen = 0;
					start = nl + 1;
					offset = chunkAt + start;
					const replay = offset <= (state.claudeReplayUntil ?? 0);
					if (!replay) delete state.claudeReplayUntil;
					const rec = !line
						? null
						: f.harness === "qwen"
							? qwenUsageLine(line)
							: f.harness === "kimi"
								? kimiUsageLine(line, state, f.kimiAgent)
								: parseLine(
										f.harness,
										line,
										state,
										replay ? undefined : batch.onLimit,
									);
					if (rec && rec.t >= since) {
						if (f.harness !== "qwen" && f.harness !== "kimi")
							this.tag(rec, f.harness);
						batch.add(rec, state, f.harness, replay);
					}
				}
				if (start < bytesRead) {
					if (carryLen + bytesRead - start <= MAX_LINE)
						carry.push(Buffer.from(buf.subarray(start, bytesRead)));
					carryLen += bytesRead - start;
				}
				sinceCommit += bytesRead;
				if (sinceCommit >= this.commitBytes) {
					// Not done: a size of -1 makes the next scan read on from here.
					this.commit(f, offset, state, batch, -1);
					batch = new Batch();
					sinceCommit = 0;
				}
			}
			this.commit(f, offset, state, batch, f.size);
		} finally {
			await fh.close();
		}
	}

	private async readAntigravity(
		directory: string,
		known: Map<string, FileRow>,
		since: number,
	) {
		for (const file of await dir(directory)) {
			if (!file.isFile() || !file.name.endsWith(".db")) continue;
			const session = file.name.slice(0, -3);
			if (!ANTIGRAVITY_SESSION_ID.test(session)) continue;
			const path = join(directory, file.name);
			const [db, wal] = await Promise.all([
				stat(path).catch(() => null),
				stat(`${path}-wal`).catch(() => null),
			]);
			if (!db) continue;
			const mtime = Math.max(db.mtimeMs, wal?.mtimeMs ?? 0);
			const size = db.size + (wal?.size ?? 0);
			const prior = known.get(path);
			if (
				mtime < since ||
				(prior?.offset === -1 && prior.mtime === mtime && prior.size === size)
			)
				continue;
			let result: Awaited<ReturnType<typeof antigravityUsage>>;
			try {
				result = await antigravityUsage(path, session);
			} catch {
				continue;
			} // A native DB can disappear or rotate during discovery.
			if (!result) continue;
			result.state.cwd =
				savedAntigravitySummary(directory, session).cwd ?? undefined;
			replaceAntigravityUsage(
				this.store,
				{ path, session, mtime, size },
				result.records.filter((r) => r.t >= since),
				result.state,
			);
			this.stored++;
			this.onCommit?.();
		}
	}

	/** Rows, seen ids and the file's offset, together. */
	private commit(
		f: Found,
		offset: number,
		state: FileState,
		batch: Batch,
		size: number,
	) {
		const db = this.store.db;
		db.exec("BEGIN IMMEDIATE");
		try {
			const seen = db.prepare(
				"INSERT OR IGNORE INTO usage_seen (key, at) VALUES (?, ?)",
			);
			const adjustment = db.prepare(
				"INSERT OR IGNORE INTO usage_claude_adjusted (key, at) VALUES (?, ?)",
			);
			const original = db.prepare("SELECT at FROM usage_seen WHERE key = ?");
			const historical = db.prepare(`SELECT 1 FROM usage_hourly
				WHERE hour=? AND harness='claude' AND model=? AND project=? AND session=?`);
			const otherOwner = db.prepare(
				`SELECT 1 FROM usage_hourly WHERE hour=? AND harness='claude' AND model=? AND project=? AND session<>? LIMIT 1`,
			);
			const recordContext =
				db.prepare(`INSERT OR IGNORE INTO usage_context_requests
				(key, ordinal, hour, harness, model, session, input, cache_read, cache_write_5m, cache_write_1h, output)
				VALUES (?,?,?,?,?,?,?,?,?,?,?)`);
			const upsert = db.prepare(`
INSERT INTO usage_hourly (hour, harness, model, project, session, input, input_unspecified, cache_read, cache_write_5m, cache_write_1h, cache_write_unspecified, output, records)
VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
ON CONFLICT (hour, harness, model, project, session) DO UPDATE SET
	input = input + excluded.input,
	input_unspecified = input_unspecified + excluded.input_unspecified,
	cache_read = cache_read + excluded.cache_read,
	cache_write_5m = cache_write_5m + excluded.cache_write_5m,
	cache_write_1h = cache_write_1h + excluded.cache_write_1h,
	cache_write_unspecified = cache_write_unspecified + excluded.cache_write_unspecified,
	output = output + excluded.output,
	records = records + excluded.records`);
			const sums = new Map<
				string,
				UsageRecord & { hour: number; n: number; project: string }
			>();
			const add = (rec: UsageRecord, project: string, n: number) => {
				const hour = Math.floor(rec.t / HOUR) * HOUR;
				const key = `${hour}\0${rec.sessionId ?? f.session}\0${rec.model}\0${project}`;
				const s = sums.get(key);
				if (!s) {
					sums.set(key, { ...rec, hour, n, project });
					return;
				}
				s.input += rec.input;
				s.inputUnspecified =
					(s.inputUnspecified ?? 0) + (rec.inputUnspecified ?? 0);
				s.cacheRead += rec.cacheRead;
				s.cacheWrite5m += rec.cacheWrite5m;
				s.cacheWrite1h += rec.cacheWrite1h;
				s.cacheWriteUnspecified =
					(s.cacheWriteUnspecified ?? 0) + (rec.cacheWriteUnspecified ?? 0);
				s.output += rec.output;
				s.n += n;
			};
			for (const { rec, project, replay } of batch.items) {
				const key = rec.dedupeId ? dedupeKey(f.harness, rec.dedupeId) : null;
				const fresh =
					!replay &&
					(key === null || Number(seen.run(key, rec.t).changes) !== 0);
				if (fresh) add(rec, project, 1);
				if (rec.longRequests?.length && key !== null) {
					const hour = Math.floor(rec.t / HOUR) * HOUR;
					const owned =
						fresh ||
						(replay &&
							(rec.claudeSession
								? rec.claudeSession === f.session
								: !otherOwner.get(hour, rec.model, project, f.session)) &&
							Number(original.get(key)?.at) === rec.t &&
							historical.get(hour, rec.model, project, f.session));
					if (owned)
						for (const [ordinal, row] of rec.longRequests.entries())
							recordContext.run(
								key,
								ordinal,
								hour,
								f.harness,
								row.model,
								f.session,
								row.input,
								row.cacheRead,
								row.cacheWrite5m,
								row.cacheWrite1h,
								row.output,
							);
				}
				const extra = rec.claudeAdjustment;
				if (!extra) continue;
				if (
					!fresh &&
					(key === null ||
						(extra.sessionId && extra.sessionId !== f.session) ||
						Number(original.get(key)?.at) !== rec.t ||
						!historical.get(
							Math.floor(rec.t / HOUR) * HOUR,
							rec.model,
							project,
							f.session,
						))
				)
					continue;
				if (key !== null && Number(adjustment.run(key, rec.t).changes) === 0)
					continue;
				add(extra.executor, project, 0);
				for (const advisor of extra.advisors) add(advisor, project, 1);
			}
			for (const s of sums.values())
				upsert.run(
					s.hour,
					f.harness,
					s.model,
					s.project,
					s.sessionId ?? f.session,
					s.input,
					s.inputUnspecified ?? 0,
					s.cacheRead,
					s.cacheWrite5m,
					s.cacheWrite1h,
					s.cacheWriteUnspecified ?? 0,
					s.output,
					s.n,
				);
			db.prepare(`
INSERT INTO usage_files (path, harness, session, offset, size, mtime, state, model, context_used, context_window, last_at)
VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
ON CONFLICT (path) DO UPDATE SET
	offset = excluded.offset, size = excluded.size, mtime = excluded.mtime,
	state = excluded.state, model = excluded.model,
	context_used = excluded.context_used, context_window = excluded.context_window,
	last_at = COALESCE(excluded.last_at, usage_files.last_at)`).run(
				f.path,
				f.harness,
				f.session,
				offset,
				// A partial last line waits: the writer finishing it changes size and mtime.
				size,
				f.mtime,
				JSON.stringify(state),
				state.model ?? null,
				state.context?.used ?? null,
				state.context?.window ?? null,
				batch.lastAt,
			);
			if (batch.limits.size || batch.answered.size)
				saveLimits(this.store, batch.limits.values(), batch.answered);
			db.exec("COMMIT");
		} catch (e) {
			db.exec("ROLLBACK");
			throw e;
		}
		this.stored++;
		this.onCommit?.();
	}

	private prune(now: number) {
		const before = now - KEEP_MS;
		const db = this.store.db;
		db.prepare("DELETE FROM usage_hourly WHERE hour < ?").run(before);
		db.prepare("DELETE FROM usage_context_requests WHERE hour < ?").run(before);
		db.prepare("DELETE FROM usage_seen WHERE at < ?").run(before);
		db.prepare("DELETE FROM usage_claude_adjusted WHERE at < ?").run(before);
		db.prepare("DELETE FROM usage_native_responses WHERE at < ?").run(before);
		db.prepare("DELETE FROM usage_files WHERE mtime < ?").run(before);
	}
}

/** What one commit adds: records with the folder they ran in, and the newest limit readings. */
class Batch {
	items: { rec: UsageRecord; project: string; replay: boolean }[] = [];
	lastAt: number | null = null;
	limits = new Map<string, LimitState>();
	/** The newest answer per harness and account (a reached limit before it is over). */
	answered = new Map<string, number>();
	readonly onLimit = (s: LimitState) => mergeLimits(this.limits, [s]);
	add(
		rec: UsageRecord,
		state: FileState,
		harness: FileHarness,
		replay: boolean,
	) {
		this.items.push({ rec, project: state.cwd ?? "", replay });
		if (harness !== "qwen" && harness !== "kimi") this.answer(rec, harness);
		if (this.lastAt === null || rec.t > this.lastAt) this.lastAt = rec.t;
	}
	/** A model answered at `rec.t` (clears an earlier hard stop). */
	answer(rec: UsageRecord, harness: UsageHarness) {
		const k = answeredKey(harness, rec.account ?? "");
		if (rec.t > (this.answered.get(k) ?? 0)) this.answered.set(k, rec.t);
	}
}

function fileRow(r: Row): FileRow {
	let state: FileState = {};
	try {
		state = JSON.parse(String(r.state ?? "{}")) as FileState;
	} catch {}
	return {
		offset: Number(r.offset) || 0,
		size: Number(r.size),
		mtime: Number(r.mtime),
		state,
	};
}

/** A 52-bit integer key for a message id (compact; collisions are negligible). */
function dedupeKey(harness: FileHarness, id: string): number {
	const h = lazyCrypto().createHash("sha1").update(`${harness}:${id}`).digest();
	return h.readUIntBE(0, 6) * 16 + (h[6]! >> 4);
}
