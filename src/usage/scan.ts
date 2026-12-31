import { lstat, open, readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { usageHarnesses } from "../harness-catalog/catalog.ts";
import {
	ANTIGRAVITY_SESSION_ID,
	antigravityConversations,
} from "../harnesses/antigravity-ident.ts";
import { savedAntigravitySummaries } from "../harnesses/antigravity-status.ts";
import {
	type AntigravityGeneration,
	antigravityUsage,
} from "../harnesses/antigravity-usage.ts";
import {
	KIMI_CHILD,
	KIMI_SESSION,
	readKimiAgents,
} from "../harnesses/kimi-state.ts";
import type { LimitState } from "../http/wire.ts";
import { lazyCrypto } from "../lazy.ts";
import type { Store } from "../store.ts";
import { priceFor, priceTable } from "../usage-prices.ts";
import { headAsync, parseJsonSafe } from "../util.ts";
import { replaceAntigravityUsage } from "./antigravity.ts";
import {
	claudeStatusPath,
	cleanStaleClaudeStatusTemps,
} from "./claude-status.ts";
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
import { OpenCodeHistory } from "./opencode.ts";
import {
	type FileState,
	parseLine,
	type UsageHarness,
	type UsageRecord,
} from "./parse.ts";
import { qwenUsageDir, qwenUsageLine } from "./qwen.ts";
import {
	metaJson,
	prepareUpsertUsageHourly,
	runUpsertUsageHourly,
	USAGE_HOURLY_CONFLICT_UPDATE,
	upsertUsageFile,
	withTransaction,
} from "./shared.ts";
import { usageSources } from "./sources.ts";

export type UsageRoots = Record<UsageHarness, string | null> & {
	antigravity?: string | null;
	gooseDb?: string | null;
	qwenUsage?: string | null;
	kimiSessions?: string | null;
	claudeState: string | null;
	claudeStatus?: string;
	opencodeDb: string | null;
	opencodeUsage: (() => Promise<OpencodeUsageAnswer>) | null;
	antigravityUsage?: (() => Promise<AntigravityUsageAnswer>) | null;
};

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
		claudeStatus: claudeStatusPath(),
		opencodeDb: opencodeDbPath(),
		opencodeUsage: askOpencodeUsage,
		antigravityUsage: askAntigravityUsage,
	};
}

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
export const WINDOW_MS = 90 * DAY;
const KEEP_MS = 100 * DAY;
const CHUNK = 1 << 20;
const COMMIT_BYTES = 32 << 20;
const MAX_LINE = 64 << 20;
const BACKFILL_MS = 8 * DAY;
const BACKFILL_BYTES = 256 * 1024;
const BACKFILL_CODEX_BYTES = 8 << 20;
const BACKFILL_KEY = "usage.limitsBackfilled";
const LOCAL_RETAG_KEY = "usage.localRetagged.2";
const ANTIGRAVITY_ROWS = 20_000;
const DEFAULTS = priceTable({});
const OPENCODE_CURSOR_KEY = "usage.opencodeLimitCursor";
const OPENCODE_ASK_KEY = "usage.opencodeAsk";
const ANTIGRAVITY_ASK_KEY = "usage.antigravityAsk";
const ASK_MS = 5 * 60_000;
const ASK_MAX_MS = 60 * 60_000;
const yieldLoop = () => new Promise<void>((resolve) => setImmediate(resolve));

type FileHarness = UsageHarness | "qwen" | "kimi";

interface Found {
	path: string;
	harness: FileHarness;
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

export interface ScanTuning {
	chunkBytes?: number;
	commitBytes?: number;
	onCommit?: () => void;
}

export class UsageScanner {
	private opencode = new OpenCodeHistory();
	private readonly store: Store;
	private readonly roots: () => UsageRoots;
	private running: Promise<void> | null = null;
	scannedAt: number | null = null;
	onStored: (() => void) | null = null;
	private stored = 0;
	private prunedAt: number | null = null;
	/** Parsed rows of the active Antigravity sessions, least recent first. */
	private antigravity = new Map<
		string,
		{ rows: AntigravityGeneration[]; fullAt: number; usedAt: number }
	>();
	private providers: Partial<Record<UsageHarness, Providers>> = {};
	private claudeMtimes = new Map<string, number>();
	private claudePlan: string | null = null;
	private claudeTempsCleanedAt = 0;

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

	scan(now = Date.now()): Promise<void> {
		this.running ??= this.scanOnce(now).finally(() => {
			this.running = null;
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
				for (const file of files) {
					const prefix = await headAsync(file.path, 512).catch(() => "");
					if (/^\s*\{\s*"type"\s*:\s*"title"/.test(prefix))
						file.harness = "omp";
				}
			}
			found.push(...files);
		}
		const addLedger = async (
			path: string,
			harness: "qwen" | "kimi",
			session: string,
			kimiAgent?: string,
		) => {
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
		};
		if (roots.qwenUsage)
			for (const f of await dir(roots.qwenUsage))
				if (
					f.isFile() &&
					/^token-usage-\d{4}-(?:0[1-9]|1[0-2])\.jsonl$/.test(f.name)
				)
					await addLedger(join(roots.qwenUsage, f.name), "qwen", "");
		if (roots.kimiSessions) {
			for (const ws of await dir(roots.kimiSessions)) {
				if (!ws.isDirectory() || !ws.name.startsWith("wd_")) continue;
				const directory = join(roots.kimiSessions, ws.name);
				for (const session of await dir(directory)) {
					if (!session.isDirectory() || !KIMI_SESSION.test(session.name))
						continue;
					const home = join(directory, session.name);
					const agents = join(home, "agents");
					if (!(await lstat(agents).catch(() => null))?.isDirectory()) continue;
					const entries = await dir(agents);
					if (entries.some((e) => e.name === "main" && e.isDirectory()))
						await addLedger(
							join(agents, "main", "wire.jsonl"),
							"kimi",
							session.name,
						);
					const children = entries.filter(
						(e) => e.isDirectory() && KIMI_CHILD.test(e.name),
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
				(f.harness !== "claude" || k.state.claudeIterations) &&
				((f.harness !== "pi" && f.harness !== "omp") || k.state.piAuxiliary)
			)
				continue;
			await this.readFile(f, k, since);
			await yieldLoop();
		}
		if (roots.antigravity)
			await this.readAntigravity(roots.antigravity, known, since, now);
		if (roots.gooseDb)
			this.stored += await scanGooseUsage(
				this.store,
				roots.gooseDb,
				since,
			).catch(() => 0);
		if (roots.opencodeDb)
			this.stored += await this.opencode
				.scan(this.store, roots.opencodeDb, since, now)
				.catch(() => 0);
		await this.readOtherLimits(roots, now);
		this.prune(now);
		this.scannedAt = Date.now();
	}

	private retagLocal() {
		if (this.store.metaGet(LOCAL_RETAG_KEY)) return;
		withTransaction(this.store, (db) => {
			const copy = db.prepare(`
INSERT INTO usage_hourly (hour, harness, model, project, session, input, cache_read, cache_write_5m, cache_write_1h, output, records)
SELECT hour, harness, ?, project, session, input, cache_read, cache_write_5m, cache_write_1h, output, records
FROM usage_hourly WHERE harness = ? AND model = ?
${USAGE_HOURLY_CONFLICT_UPDATE}`);
			const drop = db.prepare(
				"DELETE FROM usage_hourly WHERE harness = ? AND model = ?",
			);
			for (const h of ["pi", "omp"] as const) {
				const ps = this.providers[h];
				if (!ps) continue;
				for (const model of localOnlyModels(ps)) {
					if (priceFor(model, DEFAULTS)) continue;
					copy.run(tagLocal(model), h, model);
					drop.run(h, model);
				}
			}
			this.store.metaSet(LOCAL_RETAG_KEY, String(Date.now()));
		});
	}

	private tag(rec: UsageRecord, harness: UsageHarness) {
		if (!rec.provider || harness === "claude") return;
		const ps = this.providers[harness] ?? new Map();
		if (isLocalProvider(rec.provider, rec.model, ps))
			rec.model = tagLocal(rec.model);
	}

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
			const cap = f.harness === "codex" ? BACKFILL_CODEX_BYTES : BACKFILL_BYTES;
			const fh = await open(f.path, "r").catch(() => null);
			if (!fh) continue;
			try {
				let to = end;
				while (to > 0) {
					const from = Math.max(0, to - BACKFILL_BYTES, end - cap);
					const buf = Buffer.alloc(to - from);
					await fh.read(buf, 0, buf.length, from);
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
					if (f.harness !== "codex" || seen > 0 || from <= end - cap) break;
					to = cut < buf.length ? from + cut : from;
				}
			} catch {
			} finally {
				await fh.close();
			}
		}
		withTransaction(this.store, () => {
			if (batch.limits.size || batch.answered.size)
				saveLimits(this.store, batch.limits.values(), batch.answered);
			this.store.metaSet(BACKFILL_KEY, String(now));
		});
	}

	private async readOtherLimits(roots: UsageRoots, now: number) {
		if (roots.claudeStatus && now - this.claudeTempsCleanedAt >= 10 * 60_000) {
			this.claudeTempsCleanedAt = now;
			void cleanStaleClaudeStatusTemps(roots.claudeStatus, 60_000, now);
		}
		const batch = new Batch();
		for (const path of [roots.claudeState, roots.claudeStatus]) {
			if (!path) continue;
			const r = await readClaudeCached(
				path,
				this.claudeMtimes.get(path) ?? null,
			);
			if (r) {
				this.claudeMtimes.set(path, r.mtime);
				if (path === roots.claudeState) this.claudePlan = r.plan;
				for (const l of r.limits) {
					if (path === roots.claudeStatus && !l.plan && this.claudePlan)
						l.plan = this.claudePlan;
					batch.onLimit(l);
				}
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
		if (roots.opencodeUsage)
			for (const l of await this.askWithBackoff(
				OPENCODE_ASK_KEY,
				now,
				roots.opencodeUsage,
				{ running: true, ok: false } as OpencodeUsageAnswer,
				(a) => a.running,
				(a, at) => (a.running && a.ok ? opencodeGoLimits(a.data, at) : []),
			))
				batch.onLimit(l);
		if (roots.antigravityUsage)
			for (const l of await this.askWithBackoff(
				ANTIGRAVITY_ASK_KEY,
				now,
				roots.antigravityUsage,
				{ available: true, ok: false } as AntigravityUsageAnswer,
				(a) => a.available,
				(a, at) =>
					a.available && a.ok ? antigravityUsageLimits(a.data, at) : [],
			))
				batch.onLimit(l);
		if (!batch.limits.size && !batch.answered.size && !moved) return;
		const changed = withTransaction(this.store, () => {
			const ok = saveLimits(this.store, batch.limits.values(), batch.answered);
			if (moved) this.store.metaSet(OPENCODE_CURSOR_KEY, String(cursor));
			return ok;
		});
		if (changed) this.stored++;
	}

	private async askWithBackoff<A>(
		key: string,
		now: number,
		ask: () => Promise<A>,
		fallback: A,
		isUp: (a: A) => boolean,
		parse: (a: A, at: number) => LimitState[],
	): Promise<LimitState[]> {
		const saved = metaJson<{ next?: unknown; wait?: unknown }>(
			this.store,
			key,
			{},
		);
		let next = Number.isFinite(saved.next) ? Number(saved.next) : 0;
		let wait = Number.isFinite(saved.wait) ? Number(saved.wait) : ASK_MS;
		if (now < next) return [];
		const started = Date.now();
		const a = await ask().catch(() => fallback);
		if (!isUp(a)) return [];
		const at = now + (Date.now() - started);
		const limits = parse(a, at);
		if (limits.length) {
			next = at + ASK_MS;
			wait = ASK_MS;
		} else {
			next = at + wait;
			wait = Math.min(wait * 2, ASK_MAX_MS);
		}
		this.store.metaSet(key, JSON.stringify({ next, wait }));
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
			const cutoff = new Date(since - DAY).toISOString().slice(0, 10);
			for (const y of await dir(root)) {
				if (!y.isDirectory()) continue;
				for (const m of await dir(join(root, y.name))) {
					if (!m.isDirectory()) continue;
					for (const d of await dir(join(root, y.name, m.name))) {
						if (!d.isDirectory() || `${y.name}-${m.name}-${d.name}` < cutoff)
							continue;
						const day = join(root, y.name, m.name, d.name);
						for (const f of await dir(day))
							if (f.isFile() && jsonl(f.name))
								await add(join(day, f.name), source.session(f.name));
					}
				}
			}
			return out;
		}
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

	private async readFile(f: Found, known: FileRow | undefined, since: number) {
		let offset = known?.offset ?? 0;
		let state: FileState = known?.state ?? {};
		if (offset > f.size || (f.fileId && state.fileId !== f.fileId)) {
			offset = 0;
			state = {};
		}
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
		if ((f.harness === "pi" || f.harness === "omp") && !state.piAuxiliary) {
			state = { piAuxiliary: true, piReplayUntil: offset };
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
					// Older scans already counted assistant responses, including ones without IDs.
					const replay =
						offset <= (state.claudeReplayUntil ?? 0) ||
						offset <= (state.piReplayUntil ?? 0);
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
						batch.add(rec, state, f.harness, replay && !rec.piAuxiliary);
					}
				}
				if (start < bytesRead) {
					if (carryLen + bytesRead - start <= MAX_LINE)
						carry.push(Buffer.from(buf.subarray(start, bytesRead)));
					carryLen += bytesRead - start;
				}
				sinceCommit += bytesRead;
				if (sinceCommit >= this.commitBytes) {
					this.commit(f, offset, state, batch, -1);
					batch = new Batch();
					sinceCommit = 0;
				}
				await yieldLoop();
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
		now: number,
	) {
		const saved = savedAntigravitySummaries(directory);
		try {
			await this.readAntigravitySessions(directory, saved, known, since, now);
		} finally {
			saved.close();
		}
	}

	private async readAntigravitySessions(
		directory: string,
		saved: ReturnType<typeof savedAntigravitySummaries>,
		known: Map<string, FileRow>,
		since: number,
		now: number,
	) {
		const live = new Set<string>();
		const files = await dir(directory);
		// Most sessions are closed and have no WAL, so do not ask for each one.
		const wals = new Set(
			files.filter((f) => f.name.endsWith("-wal")).map((f) => f.name),
		);
		for (const file of files) {
			if (!file.isFile() || !file.name.endsWith(".db")) continue;
			const session = file.name.slice(0, -3);
			if (!ANTIGRAVITY_SESSION_ID.test(session)) continue;
			const path = join(directory, file.name);
			const [db, wal] = await Promise.all([
				stat(path).catch(() => null),
				wals.has(`${file.name}-wal`)
					? stat(`${path}-wal`).catch(() => null)
					: null,
			]);
			if (!db) continue;
			live.add(path);
			const mtime = Math.max(db.mtimeMs, wal?.mtimeMs ?? 0);
			const size = db.size + (wal?.size ?? 0);
			const prior = known.get(path);
			if (
				mtime < since ||
				(prior?.offset === -1 && prior.mtime === mtime && prior.size === size)
			)
				continue;
			// A full read each hour also finds an old row edited to the same length.
			const cached = this.antigravity.get(path);
			const held =
				cached && Math.abs(now - cached.fullAt) < HOUR ? cached : null;
			this.antigravity.delete(path);
			let result: Awaited<ReturnType<typeof antigravityUsage>>;
			try {
				result = await antigravityUsage(path, session, held?.rows);
			} catch {
				continue;
			}
			if (!result) continue;
			this.antigravity.set(path, {
				rows: result.rows,
				fullAt: held?.fullAt ?? now,
				usedAt: now,
			});
			this.trimAntigravity();
			result.state.cwd = saved.get(session).cwd ?? undefined;
			replaceAntigravityUsage(
				this.store,
				{ path, session, mtime, size },
				result.records.filter((r) => r.t >= since),
				result.state,
			);
			this.stored++;
			this.onCommit?.();
			await yieldLoop();
		}
		for (const [path, { usedAt }] of this.antigravity)
			if (!live.has(path) || Math.abs(now - usedAt) >= HOUR)
				this.antigravity.delete(path);
	}

	private trimAntigravity() {
		let total = 0;
		for (const { rows } of this.antigravity.values()) total += rows.length;
		for (const [path, { rows }] of this.antigravity) {
			if (total <= ANTIGRAVITY_ROWS) return;
			this.antigravity.delete(path);
			total -= rows.length;
		}
	}

	private commit(
		f: Found,
		offset: number,
		state: FileState,
		batch: Batch,
		size: number,
	) {
		withTransaction(this.store, (db) => {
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
			const upsert = prepareUpsertUsageHourly(db);
			const sums = new Map<
				string,
				UsageRecord & { hour: number; n: number; project: string }
			>();
			const add = (rec: UsageRecord, project: string, n: number) => {
				const hour = Math.floor(rec.t / HOUR) * HOUR;
				const key = `${hour}\0${rec.sessionId ?? f.session}\0${rec.model}\0${project}`;
				const s = sums.get(key);
				if (!s) return sums.set(key, { ...rec, hour, n, project });
				for (const k of [
					"input",
					"cacheRead",
					"cacheWrite5m",
					"cacheWrite1h",
					"output",
				] as const)
					s[k] += rec[k];
				s.inputUnspecified =
					(s.inputUnspecified ?? 0) + (rec.inputUnspecified ?? 0);
				s.cacheWriteUnspecified =
					(s.cacheWriteUnspecified ?? 0) + (rec.cacheWriteUnspecified ?? 0);
				s.n += n;
			};
			for (const { rec, project, replay } of batch.items) {
				const hour = Math.floor(rec.t / HOUR) * HOUR;
				const key = rec.dedupeId ? dedupeKey(f.harness, rec.dedupeId) : null;
				const fresh =
					!replay &&
					(key === null || Number(seen.run(key, rec.t).changes) !== 0);
				if (fresh) add(rec, project, 1);
				if (rec.longRequests?.length && key !== null) {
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
						!historical.get(hour, rec.model, project, f.session))
				)
					continue;
				if (key !== null && Number(adjustment.run(key, rec.t).changes) === 0)
					continue;
				add(extra.executor, project, 0);
				for (const advisor of extra.advisors) add(advisor, project, 1);
			}
			for (const s of sums.values())
				runUpsertUsageHourly(upsert, {
					...s,
					harness: f.harness,
					session: s.sessionId ?? f.session,
					records: s.n,
				});
			upsertUsageFile(db, {
				path: f.path,
				harness: f.harness,
				session: f.session,
				offset,
				size,
				mtime: f.mtime,
				state,
				lastAt: batch.lastAt,
			});
			if (batch.limits.size || batch.answered.size)
				saveLimits(this.store, batch.limits.values(), batch.answered);
		});
		this.stored++;
		this.onCommit?.();
	}

	private prune(now: number) {
		// Each pass reads whole tables. An hour is enough for a 100-day limit.
		if (
			this.prunedAt !== null &&
			now >= this.prunedAt &&
			now - this.prunedAt < HOUR
		)
			return;
		const before = now - KEEP_MS;
		for (const [table, col] of [
			["usage_hourly", "hour"],
			["usage_context_requests", "hour"],
			["usage_seen", "at"],
			["usage_claude_adjusted", "at"],
			["usage_native_responses", "at"],
			["usage_files", "mtime"],
		] as const)
			this.store.db
				.prepare(`DELETE FROM ${table} WHERE ${col} < ?`)
				.run(before);
		this.prunedAt = now;
	}
}

class Batch {
	items: { rec: UsageRecord; project: string; replay: boolean }[] = [];
	lastAt: number | null = null;
	limits = new Map<string, LimitState>();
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
	answer(rec: UsageRecord, harness: UsageHarness) {
		const k = answeredKey(harness, rec.account ?? "");
		if (rec.t > (this.answered.get(k) ?? 0)) this.answered.set(k, rec.t);
	}
}

function fileRow(r: Row): FileRow {
	return {
		offset: Number(r.offset) || 0,
		size: Number(r.size),
		mtime: Number(r.mtime),
		state: parseJsonSafe<FileState>(String(r.state ?? "{}")) ?? {},
	};
}

function dedupeKey(harness: FileHarness, id: string): number {
	const h = lazyCrypto().createHash("sha1").update(`${harness}:${id}`).digest();
	return h.readUIntBE(0, 6) * 16 + (h[6]! >> 4);
}
