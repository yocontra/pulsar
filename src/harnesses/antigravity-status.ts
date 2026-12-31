import { dirname, join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { openReadOnlyDb, withReadOnlyDb } from "../sqlite.ts";
import type { AgentStatus } from "../types.ts";
import { BoundedMap } from "../util.ts";
import { dbFileStamp } from "./antigravity-dialog.ts";

export interface AntigravitySummaryRow {
	status: AgentStatus;
	betweenTurns?: boolean;
	title?: string;
	cwd: string | null;
}

const summaryCache = new BoundedMap<
	string,
	{ stamp: string; rows: Map<string, AntigravitySummaryRow | null> }
>(32);

function summaryStatus(status: unknown, notFullyIdle: unknown): AgentStatus {
	switch (status) {
		case "CASCADE_RUN_STATUS_IDLE":
			return notFullyIdle === 1 ? "busy" : "idle";
		case "CASCADE_RUN_STATUS_BUSY":
		case "CASCADE_RUN_STATUS_RUNNING":
		case "CASCADE_RUN_STATUS_CANCELING":
			return "busy";
		default:
			return "unknown";
	}
}

export async function polledAntigravitySummaries(
	path: string,
	ids: string[],
): Promise<Map<string, AntigravitySummaryRow>> {
	const summaries = new Map<string, AntigravitySummaryRow>();
	if (!ids.length) return summaries;
	const uniqueIds = [...new Set(ids)];
	const stamp = await dbFileStamp(path);
	if (!stamp) {
		summaryCache.delete(path);
		return summaries;
	}
	const cached = summaryCache.get(path);
	if (cached?.stamp === stamp) {
		const missing = uniqueIds.filter((id) => !cached.rows.has(id));
		if (missing.length === 0) {
			for (const id of uniqueIds) {
				const row = cached.rows.get(id);
				if (row) summaries.set(id, row);
			}
			return summaries;
		}
	}
	const rows =
		cached?.stamp === stamp
			? cached.rows
			: new Map<string, AntigravitySummaryRow | null>();
	const toLoad = uniqueIds.filter((id) => !rows.has(id));
	try {
		withReadOnlyDb(path, (db) => {
			const columns = new Set(
				db
					.prepare("PRAGMA table_info(conversation_summaries)")
					.all()
					.map((row) => row.name),
			);
			const title = columns.has("title") ? "title" : "NULL AS title";
			const active = columns.has("not_fully_idle")
				? "not_fully_idle"
				: "0 AS not_fully_idle";
			const workspaceUris = columns.has("workspace_uris")
				? "workspace_uris"
				: "NULL AS workspace_uris";
			const query = db.prepare(
				`SELECT status, ${title}, ${active}, ${workspaceUris} FROM conversation_summaries WHERE conversation_id = ?`,
			);
			for (const id of toLoad) {
				const row = query.get(id);
				if (!row) {
					rows.set(id, null);
					continue;
				}
				const name = typeof row.title === "string" ? row.title.trim() : "";
				rows.set(id, {
					status: summaryStatus(row.status, row.not_fully_idle),
					...(row.status === "CASCADE_RUN_STATUS_IDLE" &&
						row.not_fully_idle === 1 && { betweenTurns: true }),
					...(name ? { title: name } : {}),
					cwd: savedWorkspace(row.workspace_uris),
				});
			}
		});
		summaryCache.set(path, { stamp, rows });
	} catch {}
	for (const id of uniqueIds) {
		const row = rows.get(id);
		if (row) summaries.set(id, row);
	}
	return summaries;
}

export function antigravitySummaries(path: string, ids: string[]) {
	const summaries = new Map<string, { status: AgentStatus; title?: string }>();
	if (!ids.length) return summaries;
	try {
		withReadOnlyDb(path, (db) => {
			const columns = new Set(
				db
					.prepare("PRAGMA table_info(conversation_summaries)")
					.all()
					.map((row) => row.name),
			);
			const title = columns.has("title") ? "title" : "NULL AS title";
			const active = columns.has("not_fully_idle")
				? "not_fully_idle"
				: "0 AS not_fully_idle";
			const query = db.prepare(
				`SELECT status, ${title}, ${active} FROM conversation_summaries WHERE conversation_id = ?`,
			);
			for (const id of ids) {
				const row = query.get(id);
				if (!row) continue;
				const status = summaryStatus(row.status, row.not_fully_idle);
				const name = typeof row.title === "string" ? row.title.trim() : "";
				summaries.set(id, { status, ...(name ? { title: name } : {}) });
			}
		});
	} catch {}
	return summaries;
}

function savedWorkspace(uris: unknown): string | null {
	if (typeof uris !== "string") return null;
	try {
		const values: unknown = JSON.parse(uris);
		if (Array.isArray(values)) {
			for (const value of values) {
				if (typeof value !== "string") continue;
				try {
					const url = new URL(value);
					if (
						url.protocol === "file:" &&
						(!url.hostname || url.hostname === "localhost")
					) {
						try {
							return fileURLToPath(url);
						} catch {
							if (
								process.platform === "win32" &&
								url.pathname.startsWith("/") &&
								!/^\/[A-Za-z]:/.test(url.pathname)
							) {
								const decoded = decodeURIComponent(url.pathname);
								if (!decoded.includes("\0")) return decoded;
							}
						}
					}
				} catch {}
			}
		}
	} catch {}
	return null;
}

type SavedSummary = { cwd: string | null; name?: string; lastSeen?: number };

function savedSummaryQuery(db: DatabaseSync) {
	const columns = new Set(
		db
			.prepare("PRAGMA table_info(conversation_summaries)")
			.all()
			.map((row) => row.name),
	);
	const pick = (name: string) => (columns.has(name) ? name : `NULL AS ${name}`);
	return db.prepare(
		`SELECT ${pick("workspace_uris")}, ${pick("title")}, ${pick("last_modified_time")} FROM conversation_summaries WHERE conversation_id = ?`,
	);
}

function readSavedSummary(
	query: ReturnType<typeof savedSummaryQuery>,
	sessionId: string,
): SavedSummary {
	const summary = query.get(sessionId);
	if (!summary) return { cwd: null };
	const name = typeof summary.title === "string" ? summary.title.trim() : "";
	const time =
		typeof summary.last_modified_time === "string"
			? Date.parse(summary.last_modified_time)
			: NaN;
	return {
		cwd: savedWorkspace(summary.workspace_uris),
		...(name ? { name } : {}),
		...(Number.isFinite(time) ? { lastSeen: time } : {}),
	};
}

const savedSummariesPath = (directory: string) =>
	join(dirname(directory), "conversation_summaries.db");

export function savedAntigravitySummary(
	directory: string,
	sessionId: string,
): SavedSummary {
	try {
		return withReadOnlyDb(savedSummariesPath(directory), (db) =>
			readSavedSummary(savedSummaryQuery(db), sessionId),
		);
	} catch {
		return { cwd: null };
	}
}

/**
 * The same lookup for many sessions. The database opens at the first `get` and
 * stays open until `close`, because each open parses the schema again.
 */
export function savedAntigravitySummaries(directory: string) {
	let db: DatabaseSync | null = null;
	let query: ReturnType<typeof savedSummaryQuery> | null = null;
	const close = () => {
		query = null;
		db?.close();
		db = null;
	};
	return {
		get(sessionId: string): SavedSummary {
			try {
				db ??= openReadOnlyDb(savedSummariesPath(directory));
				query ??= savedSummaryQuery(db);
				return readSavedSummary(query, sessionId);
			} catch {
				close();
				return { cwd: null };
			}
		},
		close,
	};
}
