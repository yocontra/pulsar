import { stat } from "node:fs/promises";
import { setImmediate } from "node:timers/promises";
import { openReadOnlyDb } from "../sqlite.ts";
import type { Store } from "../store.ts";
import { ACP_UNATTRIBUTED_MODEL } from "../usage-prices.ts";
import {
	count,
	prepareUpsertUsageHourly,
	runUpsertUsageHourly,
	upsertUsageFile,
	validModel,
	withTransaction,
} from "./shared.ts";

// The native history and ACP prompt totals describe the same session. Retain
// the fallback for machines without history, regardless of arrival order.
export const preferNative = `(harness <> 'opencode' OR model <> '${ACP_UNATTRIBUTED_MODEL}' OR NOT EXISTS (
 SELECT 1 FROM usage_hourly native WHERE native.harness='opencode'
 AND native.session=usage_hourly.session AND native.model <> '${ACP_UNATTRIBUTED_MODEL}'))`;

const hourMs = 3_600_000;
type Bucket = {
	hour: number;
	model: string;
	input: number;
	cacheRead: number;
	cacheWriteUnspecified: number;
	output: number;
	records: number;
};

export class OpenCodeHistory {
	private signature = "";
	async scan(store: Store, path: string, since: number, now: number) {
		const file = await stat(path).catch(() => null);
		if (!file?.isFile()) return 0;
		const wal = await stat(`${path}-wal`).catch(() => null);
		const stamp = JSON.stringify([
			path,
			file.ino,
			file.size,
			file.mtimeMs,
			wal?.mtimeMs,
			wal?.size,
		]);
		if (this.signature === stamp) return 0;
		const source = openReadOnlyDb(path);
		let changed = 0;
		try {
			source.exec("PRAGMA busy_timeout=250; BEGIN");
			const tables = new Set(
				source
					.prepare("SELECT name FROM sqlite_master WHERE type='table'")
					.all()
					.map((r) => r.name),
			);
			const modern = tables.has("session_message");
			const forks =
				modern &&
				tables.has("session_v2") &&
				source
					.prepare("PRAGMA table_info(session_v2)")
					.all()
					.some((r) => r.name === "fork_boundary");
			// Select only counters and identity fields. Never move message bodies into JS.
			const reads = [];
			for (const table of ["session_message", "message"]) {
				if (!tables.has(table)) continue;
				const v2 = table === "session_message";
				const filter = v2
					? "m.type IN ('assistant','compaction')"
					: modern
						? "NOT EXISTS (SELECT 1 FROM session_message n WHERE n.id=m.id)"
						: "1";
				const sessions = source
					.prepare(`SELECT m.session_id AS session, max(m.time_updated) AS updated, count(*) AS n, max(m.rowid) AS last
 FROM ${table} m WHERE m.time_created>=? AND ${filter} GROUP BY m.session_id`)
					.all(since);
				const query =
					source.prepare(`SELECT m.rowid AS cursor,m.time_created AS at,
 coalesce(json_extract(m.data,'$.model.id'),json_extract(m.data,'$.model.modelID'),json_extract(m.data,'$.modelID')) AS model,
 json_extract(m.data,'$.tokens.input') AS input,json_extract(m.data,'$.tokens.output') AS output,
 json_extract(m.data,'$.tokens.reasoning') AS reasoning,json_extract(m.data,'$.tokens.cache.read') AS hit,
 json_extract(m.data,'$.tokens.cache.write') AS written FROM ${table} m
 WHERE m.session_id=? AND m.rowid>? AND m.time_created>=? AND ${filter}
 AND CASE WHEN json_valid(m.data) THEN coalesce(json_extract(m.data,'$.role'),'assistant')='assistant' END
 ${
		forks && v2
			? `AND NOT EXISTS (SELECT 1 FROM session_v2 f JOIN session_message b ON b.session_id=f.fork_session_id
 AND b.id=json_extract(f.fork_boundary,'$.messageID') WHERE f.id=m.session_id AND json_valid(f.fork_boundary)
 AND m.time_created<f.time_created AND (m.seq<b.seq OR (m.seq=b.seq AND json_extract(f.fork_boundary,'$.type')='through')))`
			: ""
 }
 ORDER BY m.rowid LIMIT 256`);
				reads.push({ sessions, query });
			}
			const signatures = new Map<string, string>();
			for (const { sessions } of reads)
				for (const { session, n, updated, last } of sessions) {
					if (typeof session !== "string" || !session || session.length > 200)
						continue;
					signatures.set(
						session,
						(signatures.get(session) ?? "") +
							JSON.stringify([n, updated, last]),
					);
				}
			const previous = store.db.prepare(
				"SELECT json_extract(state,'$.fileId') AS stamp FROM usage_files WHERE path=?",
			);
			const clear = store.db.prepare(
				"DELETE FROM usage_hourly WHERE harness='opencode' AND session=? AND model<>?",
			);
			const put = prepareUpsertUsageHourly(store.db);
			for (const [session, key] of signatures) {
				const id = `${path}#${session}`;
				const fileId = `${file.ino}:${key}`;
				if (previous.get(id)?.stamp === fileId) continue;
				const buckets = new Map<string, Bucket>();
				let lastAt = 0;
				let latestModel: string | undefined;
				for (const { query } of reads) {
					let cursor = 0;
					for (;;) {
						const rows = query.all(session, cursor, since);
						for (const r of rows) {
							cursor = Number(r.cursor);
							const at = count(r.at),
								input = count(r.input ?? 0),
								output = count(r.output ?? 0),
								reasoning = count(r.reasoning ?? 0),
								hit = count(r.hit ?? 0),
								written = count(r.written ?? 0);
							if (
								!at ||
								at > now + 60000 ||
								!validModel(r.model) ||
								r.model === ACP_UNATTRIBUTED_MODEL ||
								input === null ||
								output === null ||
								reasoning === null ||
								hit === null ||
								written === null ||
								!(input + output + reasoning + hit + written)
							)
								continue;
							const hour = Math.floor(at / hourMs) * hourMs;
							const k = `${hour}:${r.model}`;
							const b = buckets.get(k) ?? {
								hour,
								model: r.model,
								input: 0,
								output: 0,
								cacheRead: 0,
								cacheWriteUnspecified: 0,
								records: 0,
							};
							b.input += input;
							b.output += output + reasoning;
							b.cacheRead += hit;
							b.cacheWriteUnspecified += written;
							b.records++;
							buckets.set(k, b);
							if (at >= lastAt) {
								lastAt = at;
								latestModel = r.model;
							}
						}
						if (rows.length < 256) break;
						await setImmediate();
					}
				}
				withTransaction(store, (db) => {
					clear.run(session, ACP_UNATTRIBUTED_MODEL);
					for (const b of buckets.values())
						runUpsertUsageHourly(put, {
							...b,
							harness: "opencode",
							session,
							project: "",
						});
					upsertUsageFile(
						db,
						{
							path: id,
							harness: "opencode",
							session,
							offset: -1,
							size: buckets.size,
							mtime: now,
							state: { fileId, model: latestModel },
							lastAt: lastAt || null,
						},
						false,
					);
				});
				changed++;
				await setImmediate();
			}
			this.signature = stamp;
			return changed;
		} finally {
			source.close();
		}
	}
}
