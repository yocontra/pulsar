import type { DatabaseSync, StatementSync } from "node:sqlite";
import type { Store } from "../store.ts";
import { parseJsonSafe } from "../util.ts";
import type { FileState } from "./parse.ts";

export type Json = Record<string, unknown>;

export const obj = (v: unknown): Json | null =>
	v && typeof v === "object" && !Array.isArray(v) ? (v as Json) : null;

export const str = (v: unknown) => (typeof v === "string" && v ? v : null);

export const fin = (v: unknown) =>
	typeof v === "number" && Number.isFinite(v) ? v : null;

export const count = (v: unknown) =>
	typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : null;

export function time(v: unknown): number | null {
	if (typeof v === "number" && Number.isFinite(v)) return v;
	if (typeof v !== "string") return null;
	const t = Date.parse(v);
	return Number.isFinite(t) ? t : null;
}

export function validModel(v: unknown): v is string {
	return (
		typeof v === "string" &&
		v.length > 0 &&
		v.length <= 200 &&
		!/\p{Cc}/u.test(v)
	);
}

export function withTransaction<T>(
	store: Store,
	fn: (db: DatabaseSync) => T,
): T {
	const { db } = store;
	db.exec("BEGIN IMMEDIATE");
	try {
		const out = fn(db);
		db.exec("COMMIT");
		return out;
	} catch (error) {
		db.exec("ROLLBACK");
		throw error;
	}
}

export function metaJson<T>(store: Store, key: string, fallback: T): T {
	const raw = store.metaGet(key);
	if (!raw) return fallback;
	return parseJsonSafe<T>(raw) ?? fallback;
}

export const USAGE_HOURLY_CONFLICT_UPDATE = `ON CONFLICT (hour, harness, model, project, session) DO UPDATE SET
	input = input + excluded.input,
	input_unspecified = input_unspecified + excluded.input_unspecified,
	cache_read = cache_read + excluded.cache_read,
	cache_write_5m = cache_write_5m + excluded.cache_write_5m,
	cache_write_1h = cache_write_1h + excluded.cache_write_1h,
	cache_write_unspecified = cache_write_unspecified + excluded.cache_write_unspecified,
	output = output + excluded.output,
	records = records + excluded.records`;

export function prepareUpsertUsageHourly(db: DatabaseSync): StatementSync {
	return db.prepare(
		`INSERT INTO usage_hourly (hour, harness, model, project, session, input, input_unspecified, cache_read, cache_write_5m, cache_write_1h, cache_write_unspecified, output, records)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		${USAGE_HOURLY_CONFLICT_UPDATE}`,
	);
}

export function runUpsertUsageHourly(
	stmt: StatementSync,
	row: {
		hour: number;
		harness: string;
		model: string;
		project: string;
		session: string;
		input: number;
		inputUnspecified?: number;
		cacheRead: number;
		cacheWrite5m?: number;
		cacheWrite1h?: number;
		cacheWriteUnspecified?: number;
		output: number;
		records: number;
	},
) {
	stmt.run(
		row.hour,
		row.harness,
		row.model,
		row.project,
		row.session,
		row.input,
		row.inputUnspecified ?? 0,
		row.cacheRead,
		row.cacheWrite5m ?? 0,
		row.cacheWrite1h ?? 0,
		row.cacheWriteUnspecified ?? 0,
		row.output,
		row.records,
	);
}

export function upsertUsageFile(
	db: DatabaseSync,
	row: {
		path: string;
		harness: string;
		session: string;
		offset: number;
		size: number;
		mtime: number;
		state: FileState;
		lastAt: number | null;
	},
	coalesceLastAt = true,
) {
	db.prepare(
		`INSERT INTO usage_files (path, harness, session, offset, size, mtime, state, model, context_used, context_window, last_at)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		ON CONFLICT (path) DO UPDATE SET
			harness = excluded.harness, session = excluded.session,
			offset = excluded.offset, size = excluded.size, mtime = excluded.mtime,
			state = excluded.state, model = excluded.model,
			context_used = excluded.context_used, context_window = excluded.context_window,
			last_at = ${coalesceLastAt ? "COALESCE(excluded.last_at, usage_files.last_at)" : "excluded.last_at"}`,
	).run(
		row.path,
		row.harness,
		row.session,
		row.offset,
		row.size,
		row.mtime,
		JSON.stringify(row.state),
		row.state.model ?? null,
		row.state.context?.used ?? null,
		row.state.context?.window ?? null,
		row.lastAt,
	);
}
