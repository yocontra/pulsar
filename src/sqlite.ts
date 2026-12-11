import { createRequire } from "node:module";
import type { DatabaseSync } from "node:sqlite";

let cached: typeof import("node:sqlite") | null = null;

export function loadSqlite(): typeof import("node:sqlite") {
	if (cached) return cached;
	const emitWarning = process.emitWarning;
	try {
		process.emitWarning = ((warning: string | Error, ...options: unknown[]) => {
			if (
				options[0] === "ExperimentalWarning" &&
				warning ===
					"SQLite is an experimental feature and might change at any time"
			)
				return;
			Reflect.apply(emitWarning, process, [warning, ...options]);
		}) as typeof process.emitWarning;
		cached = createRequire(import.meta.url)(
			"node:sqlite",
		) as typeof import("node:sqlite");
		return cached;
	} finally {
		process.emitWarning = emitWarning;
	}
}

export function openReadOnlyDb(path: string): DatabaseSync {
	const { DatabaseSync: Db } = loadSqlite();
	return new Db(path, { readOnly: true });
}

export function withReadOnlyDb<T>(
	path: string,
	fn: (db: DatabaseSync) => T,
): T {
	const db = openReadOnlyDb(path);
	try {
		return fn(db);
	} finally {
		db.close();
	}
}
