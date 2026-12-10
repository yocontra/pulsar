import { stat } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { openReadOnlyDb } from "../sqlite.ts";
import type { Store } from "../store.ts";

export function gooseUsagePath() {
	const configured = process.env.GOOSE_PATH_ROOT;
	const dir =
		configured && isAbsolute(configured)
			? join(configured, "data")
			: join(
					process.env.XDG_DATA_HOME || join(homedir(), ".local", "share"),
					"goose",
				);
	return join(dir, "sessions", "sessions.db");
}

const HOUR = 3_600_000;
const WINDOW_BATCH = 1024;

type Row = Record<string, unknown>;

const count = (x: unknown) =>
	typeof x === "number" && Number.isSafeInteger(x) && x >= 0 ? x : null;

function response(row: Row) {
	const { model, session_id: session, working_dir: cwd } = row;
	const id = count(row.id);
	const at = count(row.created_timestamp);
	const input = count(row.input_tokens);
	const output = count(row.output_tokens);
	const total = count(row.total_tokens);
	const read = count(row.cache_read_tokens);
	const write = count(row.cache_write_tokens);
	if (
		!id ||
		!at ||
		!total ||
		input === null ||
		output === null ||
		input + output !== total ||
		(read === null && row.cache_read_tokens != null) ||
		(write === null && row.cache_write_tokens != null) ||
		typeof model !== "string" ||
		!model ||
		model.length > 200 ||
		/\p{Cc}/u.test(model) ||
		typeof session !== "string" ||
		!/^[a-zA-Z0-9_-]{1,190}$/.test(session)
	)
		return null;
	const remainder = input - (read ?? 0) - (write ?? 0);
	if (remainder < 0) return null;
	const hasSplit = read !== null && write !== null;
	return {
		id,
		at: at * 1000,
		model,
		session,
		cwd: typeof cwd === "string" ? cwd : "",
		input: hasSplit ? remainder : 0,
		inputUnspecified: hasSplit ? 0 : remainder,
		read: read ?? 0,
		write: write ?? 0,
		output,
	};
}

/** Independently tracked provider responses, not the last response in each ACP prompt. */
export async function scanGooseUsage(
	store: Store,
	path: string,
	since: number,
) {
	const file = await stat(path).catch(() => null);
	if (!file?.isFile()) return 0;
	const identity = `${file.dev}:${file.ino}:${file.birthtimeMs}:`;
	const cursorKey = "usage.goose-ledger";
	const previous = store.metaGet(cursorKey);
	const sameSource = previous?.startsWith(identity);
	const priorId = sameSource
		? Number(previous?.slice(identity.length)) || 0
		: 0;
	const source = openReadOnlyDb(path);
	let stored = 0;
	try {
		// The maximum row ID fixes the scope of this pass without keeping a long
		// read transaction on the writer's WAL. Goose appends AUTOINCREMENT rows.
		const max =
			count(
				source.prepare("SELECT MAX(id) AS id FROM usage_ledger").get()?.id,
			) ?? 0;
		const replaced = previous != null && (!sameSource || max < priorId);
		if (!replaced && max === priorId) return 0;
		let cursor = replaced ? 0 : priorId;
		const batch = source.prepare(`SELECT u.*,s.working_dir
			FROM usage_ledger u JOIN sessions s ON s.id=u.session_id
			WHERE u.id>? AND u.id<=? AND u.created_timestamp>=?
				AND u.cost_source IS NOT 'carried_forward'
			ORDER BY u.id LIMIT ${WINDOW_BATCH}`);
		const { db } = store;
		if (replaced) {
			// Goose can reuse a session ID in a different database. Rebuild
			// the configured source instead of mixing unrelated sessions.
			db.exec("BEGIN IMMEDIATE");
			try {
				db.exec("DELETE FROM usage_hourly WHERE harness='goose'");
				store.metaSet(cursorKey, `${identity}0`);
				db.exec("COMMIT");
			} catch (error) {
				db.exec("ROLLBACK");
				throw error;
			}
			stored++;
		}
		const add = db.prepare(`INSERT INTO usage_hourly
			(hour,harness,model,project,session,input,input_unspecified,cache_read,cache_write_unspecified,output,records)
			VALUES (?,'goose',?,?,?,?,?,?,?,?,1)
			ON CONFLICT (hour,harness,model,project,session) DO UPDATE SET
			input=input+excluded.input,input_unspecified=input_unspecified+excluded.input_unspecified,
			cache_read=cache_read+excluded.cache_read,
			cache_write_unspecified=cache_write_unspecified+excluded.cache_write_unspecified,
			output=output+excluded.output,records=records+1`);
		while (cursor < max) {
			const rows = batch.all(cursor, max, Math.floor(since / 1000));
			cursor = rows.length === WINDOW_BATCH ? Number(rows.at(-1)?.id) : max;
			db.exec("BEGIN IMMEDIATE");
			try {
				for (const raw of rows) {
					const r = response(raw);
					if (!r || r.at < since) continue;

					add.run(
						Math.floor(r.at / HOUR) * HOUR,
						r.model,
						r.cwd,
						r.session,
						r.input,
						r.inputUnspecified,
						r.read,
						r.write,
						r.output,
					);
					stored++;
				}
				store.metaSet(cursorKey, identity + String(cursor));
				db.exec("COMMIT");
			} catch (error) {
				db.exec("ROLLBACK");
				throw error;
			}
			if (cursor < max)
				await new Promise<void>((resolve) => setImmediate(resolve));
		}
		return stored;
	} finally {
		source.close();
	}
}
