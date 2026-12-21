import type { Store } from "../store.ts";
import type { FileState, UsageRecord } from "./parse.ts";
import { upsertUsageFile, withTransaction } from "./shared.ts";

type NativeRow = {
	at: number;
	model: string;
	input: number;
	cache_read: number;
	cache_write: number;
	output: number;
};

const same = (a: NativeRow, b: NativeRow) =>
	a.at === b.at &&
	a.model === b.model &&
	a.input === b.input &&
	a.cache_read === b.cache_read &&
	a.cache_write === b.cache_write &&
	a.output === b.output;

/**
 * Makes the stored responses of one Antigravity session match `records`.
 * Only rows that differ are written: the scanner calls this every time the
 * session database changes, and response ids land all over the
 * `usage_native_owner` index, so rewriting the whole session each time
 * rewrote most of that index on every scan.
 */
export function replaceAntigravityUsage(
	store: Store,
	file: { session: string; path: string; size: number; mtime: number },
	records: UsageRecord[],
	state: FileState,
) {
	const want = new Map<string, NativeRow>();
	let latest: number | null = null;
	for (const r of records) {
		latest = Math.max(latest ?? 0, r.t);
		// The first record of a response wins, as INSERT OR IGNORE did.
		if (want.has(r.dedupeId!)) continue;
		want.set(r.dedupeId!, {
			at: r.t,
			model: r.model,
			input: r.input,
			cache_read: r.cacheRead,
			cache_write: r.cacheWrite5m,
			output: r.output,
		});
	}
	withTransaction(store, (db) => {
		const have = new Map<string, NativeRow>();
		for (const row of db
			.prepare(
				"SELECT response,at,model,input,cache_read,cache_write,output FROM usage_native_responses WHERE session=?",
			)
			.all(file.session) as Array<NativeRow & { response: string }>) {
			const { response, ...rest } = row;
			have.set(response, {
				...rest,
				at: Number(rest.at),
				input: Number(rest.input),
				cache_read: Number(rest.cache_read),
				cache_write: Number(rest.cache_write),
				output: Number(rest.output),
			});
		}
		const touched: string[] = [];
		const del = db.prepare(
			"DELETE FROM usage_native_responses WHERE session=? AND response=?",
		);
		for (const response of have.keys())
			if (!want.has(response)) {
				del.run(file.session, response);
				touched.push(response);
			}
		const put = db.prepare(
			`INSERT INTO usage_native_responses (session,response,at,model,input,cache_read,cache_write,output) VALUES (?,?,?,?,?,?,?,?)
			ON CONFLICT(session,response) DO UPDATE SET at=excluded.at, model=excluded.model, input=excluded.input,
				cache_read=excluded.cache_read, cache_write=excluded.cache_write, output=excluded.output`,
		);
		for (const [response, r] of want) {
			const old = have.get(response);
			if (old && same(old, r)) continue;
			put.run(
				file.session,
				response,
				r.at,
				r.model,
				r.input,
				r.cache_read,
				r.cache_write,
				r.output,
			);
			touched.push(response);
		}
		const priorCwd = (
			db
				.prepare(
					"SELECT json_extract(state, '$.cwd') AS cwd FROM usage_files WHERE path=?",
				)
				.get(file.path) as { cwd: string | null } | undefined
		)?.cwd;
		upsertUsageFile(
			db,
			{ ...file, harness: "antigravity", offset: -1, state, lastAt: latest },
			false,
		);
		// usage_hourly depends only on the rows and the session's project.
		if (
			touched.length === 0 &&
			priorCwd !== undefined &&
			(priorCwd ?? undefined) === state.cwd
		)
			return;
		const sessions = db
			.prepare(
				"SELECT DISTINCT session FROM usage_native_responses WHERE response IN (SELECT value FROM json_each(?))",
			)
			.all(JSON.stringify(touched));
		const clear = db.prepare(
			"DELETE FROM usage_hourly WHERE harness='antigravity' AND session=?",
		);
		const rebuild =
			db.prepare(`INSERT INTO usage_hourly (hour,harness,model,project,session,input,cache_read,cache_write_5m,output,records)
			SELECT (n.at/3600000)*3600000, 'antigravity', n.model, coalesce((SELECT json_extract(f.state, '$.cwd') FROM usage_files f WHERE f.harness='antigravity' AND f.session=n.session LIMIT 1), ''), n.session, sum(n.input), sum(n.cache_read), sum(n.cache_write), sum(n.output), count(*)
			FROM usage_native_responses n WHERE n.session=? AND NOT EXISTS (
				SELECT 1 FROM usage_native_responses owner WHERE owner.response=n.response AND (owner.at,owner.session)<(n.at,n.session))
			GROUP BY (n.at/3600000),n.model`);
		for (const session of new Set([
			file.session,
			...sessions.map((r) => String(r.session)),
		])) {
			clear.run(session);
			rebuild.run(session);
		}
	});
}
