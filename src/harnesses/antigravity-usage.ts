import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import {
	ANTIGRAVITY_SESSION_ID,
	antigravityConversations,
} from "./antigravity-ident.ts";
import { message, utf8 } from "./antigravity-proto.ts";
import { withReadOnlyDb, withReadOnlyDbAsync } from "./shared.ts";
import type { FileState, UsageRecord } from "./usage-record.ts";

function varint(bytes: Uint8Array, offset: number) {
	let value = 0;
	for (let shift = 0; offset < bytes.length && shift < 56; shift += 7) {
		const b = bytes[offset++]!;
		value += (b & 127) * 2 ** shift;
		if (b < 128 && Number.isSafeInteger(value)) return { value, offset };
	}
	throw new Error("Invalid generation index");
}

type Slice = { at: number; length: number };

const generationQuery = (db: DatabaseSync) =>
	db.prepare("SELECT substr(data,?,?) AS part FROM gen_metadata WHERE idx=?");

function generation(
	query: ReturnType<typeof generationQuery>,
	idx: number,
	size: number,
) {
	let cache = new Uint8Array(0),
		start = -1;
	function read(at: number, length: number) {
		if (at < start || at + length > start + cache.length) {
			cache = query.get(at + 1, Math.max(2048, length), idx)!
				.part as typeof cache;
			start = at;
		}
		return cache.subarray(at - start, at - start + length);
	}
	function selected(range: Slice, keys: number[]) {
		const end = range.at + range.length;
		const found = new Map<number, Slice>();
		for (let at = range.at; at < end; ) {
			const header = read(at, Math.min(20, end - at));
			const tag = varint(header, 0);
			const wire = tag.value % 8;
			const field = Math.floor(tag.value / 8);
			if (wire === 2) {
				const len = varint(header, tag.offset);
				at += len.offset;
				if (len.value > end - at) throw new Error("Invalid generation field");
				if (keys.includes(field)) found.set(field, { at, length: len.value });
				at += len.value;
			} else if (wire === 0) {
				let i = tag.offset;
				while (i < header.length && header[i]! >= 128) i++;
				if (i === header.length) throw new Error("Invalid generation scalar");
				at += i + 1;
			} else if (wire === 1 || wire === 5)
				at += tag.offset + (wire === 1 ? 8 : 4);
			else throw new Error("Unsupported generation field");
		}
		return found;
	}
	function bytes(s: Slice | undefined, max = 65536) {
		return s && s.length <= max ? read(s.at, s.length) : undefined;
	}
	const root = selected({ at: 0, length: size }, [1, 2]);
	const stats = root.get(1);
	if (!stats) return null;
	const meta = selected(stats, [4, 9, 18, 19, 21]);
	const raw = utf8(bytes(meta.get(19), 256)) || utf8(bytes(meta.get(18), 256));
	const display = utf8(bytes(meta.get(21), 256));
	const namedModel = (
		raw ||
		display
			.toLowerCase()
			.replace(/\s*\((?:low|medium|high|xhigh|max)\)$/i, "")
			.replace(/\s+/g, "-")
	).replace(/-tiered-(?:low|medium|high|xhigh|max)$/, "");
	const packed = root.get(2);
	const step = packed?.length
		? varint(read(packed.at, Math.min(10, packed.length)), 0).value
		: null;
	const usage = message(bytes(meta.get(4)));
	const context = message(message(bytes(meta.get(9))).get(10));
	const modelId = count(usage.get(1));
	return {
		model: namedModel || (modelId ? `antigravity-model-${modelId}` : ""),
		step,
		usage,
		context,
	};
}

function count(raw: number | Uint8Array | undefined) {
	return typeof raw === "number" && Number.isSafeInteger(raw) && raw >= 0
		? raw
		: 0;
}

export function antigravityModelFromDb(
	db: DatabaseSync,
	sessionId: string,
): string | null {
	if (!ANTIGRAVITY_SESSION_ID.test(sessionId)) return null;
	try {
		if (
			!db
				.prepare("SELECT 1 FROM trajectory_meta WHERE cascade_id=? LIMIT 1")
				.get(sessionId)
		)
			return null;
		const query = generationQuery(db);
		for (const r of db
			.prepare(
				"SELECT idx,length(data) AS size FROM gen_metadata ORDER BY idx DESC LIMIT 8",
			)
			.all()) {
			const gen = generation(query, Number(r.idx), Number(r.size));
			if (gen?.model) return gen.model;
		}
		return null;
	} catch {
		return null;
	}
}

export function antigravityModel(
	sessionId: string | null | undefined,
	directory = antigravityConversations(),
) {
	if (!sessionId || !ANTIGRAVITY_SESSION_ID.test(sessionId)) return null;
	try {
		return withReadOnlyDb(join(directory, `${sessionId}.db`), (db) =>
			antigravityModelFromDb(db, sessionId),
		);
	} catch {
		return null;
	}
}

/** One parsed generation. `model` is null when the row did not parse. */
export interface AntigravityGeneration {
	idx: number;
	size: number;
	model: string | null;
	context: FileState["context"];
	record: UsageRecord | null;
}

/** Rows before the first changed one that are read again each time. */
const RECHECK = 8;

/**
 * Reads the usage of one session. `prior` is the `rows` of an earlier read:
 * rows it already holds are not read again. A session can be rewound and use
 * an index again, so a shorter table drops `prior`, and so does a recent row
 * that now holds a different response.
 */
export function antigravityUsage(
	path: string,
	session: string,
	prior: AntigravityGeneration[] = [],
) {
	return withReadOnlyDbAsync(path, async (db) => {
		db.exec("BEGIN");
		if (
			!db
				.prepare("SELECT 1 FROM trajectory_meta WHERE cascade_id=? LIMIT 1")
				.get(session)
		)
			return null;

		const found = db
			.prepare("SELECT idx,length(data) AS size FROM gen_metadata ORDER BY idx")
			.all()
			.map((r) => ({ idx: Number(r.idx), size: Number(r.size) }));
		const query = generationQuery(db);
		const clock = db.prepare(
			"SELECT metadata FROM steps WHERE idx=? AND length(metadata)<=65536",
		);
		const parse = (idx: number, size: number): AntigravityGeneration => {
			const out: AntigravityGeneration = {
				idx,
				size,
				model: null,
				context: undefined,
				record: null,
			};
			try {
				const g = generation(query, idx, size);
				if (!g?.model || g.step === null) return out;
				out.model = g.model;
				const used = g.context.get(1),
					window = g.context.get(4);
				if (typeof used === "number")
					out.context = { used, window: count(window) || null };
				const time = message(
					message(clock.get(g.step)?.metadata as Uint8Array | undefined).get(1),
				);
				const t =
					count(time.get(1)) * 1000 + Math.floor(count(time.get(2)) / 1000000);
				if (!t || !g.usage.size) return out;
				const u = g.usage;
				const id = utf8(u.get(7)) || utf8(u.get(11));
				const rec = {
					t,
					model: g.model,
					input: count(u.get(2)),
					output: count(u.get(3)),
					cacheRead: count(u.get(5)),
					cacheWrite5m: count(u.get(4)),
					cacheWrite1h: 0,
					dedupeId: id || `${session}/${idx}`,
				};
				if (rec.input || rec.output || rec.cacheRead || rec.cacheWrite5m)
					out.record = rec;
			} catch {}
			return out;
		};

		let yieldAt = performance.now() + 8;
		const read = async (held: AntigravityGeneration[]) => {
			let same = 0;
			while (
				same < held.length &&
				held[same]!.idx === found[same]!.idx &&
				held[same]!.size === found[same]!.size
			)
				same++;
			const rows: AntigravityGeneration[] = [];
			for (const [i, { idx, size }] of found.entries()) {
				const old = i < same ? held[i]! : null;
				// The step clock of a row can arrive after the row does.
				if (old?.record && i < same - RECHECK) {
					rows.push(old);
					continue;
				}
				if (performance.now() >= yieldAt) {
					await new Promise<void>((resolve) => setImmediate(resolve));
					yieldAt = performance.now() + 8;
				}
				const row = parse(idx, size);
				if (
					old?.record &&
					(old.record.dedupeId !== row.record?.dedupeId ||
						old.record.t !== row.record?.t)
				)
					return null;
				rows.push(row);
			}
			return rows;
		};
		const rows =
			(prior.length <= found.length ? await read(prior) : null) ??
			(await read([]))!;

		const records: UsageRecord[] = [];
		const state: FileState = {};
		for (const row of rows) {
			if (row.model !== null) {
				state.model = row.model;
				state.context = row.context;
			}
			if (row.record) records.push(row.record);
		}
		return { records, state, rows };
	});
}
