import type { FileHandle } from "node:fs/promises";
import type { DatabaseSync } from "node:sqlite";

const BLOCK = 64 * 1024;
const MAX_STRING = 32 * 1024;
const MAX_RECORD = 128 * 1024;
const CHECKPOINT = 256;

/** Pi records can contain megabytes of model output in one JSON string. Only
 * retain bounded strings and structure. A long result is irrelevant to routing. */
class JournalLine {
	private readonly bytes = Buffer.allocUnsafe(MAX_RECORD);
	private length = 0;
	private quote = -1;
	private escaped = false;
	private dropping = false;
	private overflow = false;

	append(data: Buffer) {
		if (this.overflow) return;
		for (const byte of data) {
			if (this.quote === -1) {
				if (byte === 34) this.quote = this.length;
			} else {
				if (!this.dropping && this.length - this.quote > MAX_STRING) {
					this.length = this.quote;
					this.dropping = true;
				}
				if (this.escaped) this.escaped = false;
				else if (byte === 92) this.escaped = true;
				else if (byte === 34) {
					this.quote = -1;
					if (this.dropping) {
						this.dropping = false;
						this.length += this.bytes.write("null", this.length);
						continue;
					}
				}
			}
			if (!this.dropping) {
				if (this.length >= MAX_RECORD - 4) {
					this.overflow = true;
					return;
				}
				this.bytes[this.length++] = byte;
			}
		}
	}
	complete(part: Buffer): Record<string, unknown> | undefined {
		// Most rows fit in one block and never mention child records.
		if (!this.length && !this.overflow && !part.includes('"subagents:record"'))
			return;
		this.append(part);
		return this.finish();
	}
	private finish(): Record<string, unknown> | undefined {
		const buf = this.bytes.subarray(0, this.length);
		const candidate = !this.overflow && buf.includes('"subagents:record"');
		this.length = 0;
		this.quote = -1;
		this.dropping = false;
		this.overflow = false;
		this.escaped = false;
		if (!candidate) return;
		try {
			const row = JSON.parse(buf.toString("utf8"));
			if (
				row?.type === "custom" &&
				row.customType === "subagents:record" &&
				row.data &&
				typeof row.data === "object"
			)
				return row.data;
		} catch {}
	}
}

interface Progress {
	dev: string;
	ino: string;
	mtime: number;
	ctime: number;
	head: Buffer;
	offset: number;
	complete: number;
	completeCheckpoint: Buffer;
	checkpoint: Buffer;
	line: JournalLine;
}

export class PiJournalIndex {
	private readonly progress = new Map<string, Progress>();
	private readonly loading = new Map<string, Promise<void>>();
	private readonly db: DatabaseSync;
	constructor(db: DatabaseSync) {
		this.db = db;
		db.exec(`CREATE TEMP TABLE IF NOT EXISTS pi_child_journal (
			path TEXT NOT NULL, key TEXT NOT NULL, position INTEGER NOT NULL, metadata TEXT NOT NULL,
			PRIMARY KEY(path,key)
		) WITHOUT ROWID;
		CREATE INDEX IF NOT EXISTS temp.pi_child_recent ON pi_child_journal(path,position DESC);
		CREATE TEMP TABLE IF NOT EXISTS pi_child_offsets (
			path TEXT PRIMARY KEY, dev TEXT, ino TEXT, mtime REAL, ctime REAL,
			position INTEGER, head BLOB, checkpoint BLOB
		) WITHOUT ROWID`);
	}

	async update(
		file: FileHandle,
		path: string,
		save: (row: Record<string, unknown>) => unknown,
	) {
		for (;;) {
			const pending = this.loading.get(path);
			if (!pending) break;
			await pending;
		}
		const op = this.scan(file, path, save);
		this.loading.set(path, op);
		try {
			await op;
		} finally {
			this.loading.delete(path);
		}
	}

	private async scan(
		file: FileHandle,
		path: string,
		save: (row: Record<string, unknown>) => unknown,
	) {
		const st = await file.stat();
		let state = this.progress.get(path);
		if (!state) {
			const saved = this.db
				.prepare("SELECT * FROM pi_child_offsets WHERE path=?")
				.get(path);
			if (saved) {
				const offset = Number(saved.position),
					checkpoint = Buffer.from(saved.checkpoint as Uint8Array);
				state = {
					dev: String(saved.dev),
					ino: String(saved.ino),
					mtime: Number(saved.mtime),
					ctime: Number(saved.ctime),
					head: Buffer.from(saved.head as Uint8Array),
					offset,
					complete: offset,
					checkpoint,
					completeCheckpoint: checkpoint,
					line: new JournalLine(),
				};
			}
		}
		let reset =
			!state ||
			state.dev !== String(st.dev) ||
			state.ino !== String(st.ino) ||
			state.offset > st.size;
		if (
			state &&
			!reset &&
			st.size === state.offset &&
			st.mtimeMs === state.mtime &&
			st.ctimeMs === state.ctime
		)
			return;
		if (state && !reset) {
			const bytes = Buffer.allocUnsafe(state.checkpoint.length);
			const read = await file.read(
				bytes,
				0,
				bytes.length,
				state.offset - bytes.length,
			);
			const head = Buffer.allocUnsafe(state.head.length);
			const first = await file.read(head, 0, head.length, 0);
			reset =
				first.bytesRead !== head.length ||
				!head.equals(state.head) ||
				st.size === state.offset ||
				read.bytesRead !== bytes.length ||
				!bytes.equals(state.checkpoint);
		}
		const remove = this.db.prepare("DELETE FROM pi_child_journal WHERE path=?");
		if (reset || !state) {
			remove.run(path);
			this.db.prepare("DELETE FROM pi_child_offsets WHERE path=?").run(path);
			state = {
				dev: String(st.dev),
				ino: String(st.ino),
				mtime: -1,
				ctime: -1,
				head: Buffer.alloc(0),
				offset: 0,
				complete: 0,
				completeCheckpoint: Buffer.alloc(0),
				checkpoint: Buffer.alloc(0),
				line: new JournalLine(),
			};
		}
		this.progress.delete(path);
		this.progress.set(path, state);
		if (this.progress.size > 32)
			for (const old of this.progress.keys()) {
				if (old === path || this.loading.has(old)) continue;
				this.progress.delete(old);
				break;
			}
		const buffer = Buffer.allocUnsafe(BLOCK);
		const write = this.db.prepare(
			"INSERT OR REPLACE INTO pi_child_journal(path,key,position,metadata) VALUES(?,?,?,?)",
		);
		const invalidate = this.db.prepare(
			"DELETE FROM pi_child_journal WHERE path=? AND key=?",
		);
		try {
			while (state.offset < st.size) {
				const { bytesRead } = await file.read(
					buffer,
					0,
					Math.min(BLOCK, st.size - state.offset),
					state.offset,
				);
				if (!bytesRead) throw new Error("Pi session changed while reading.");
				const part = buffer.subarray(0, bytesRead);
				if (state.head.length < CHECKPOINT)
					state.head = Buffer.concat([
						state.head,
						part.subarray(0, CHECKPOINT - state.head.length),
					]);
				let start = 0;
				for (
					let end = part.indexOf(10);
					end !== -1;
					end = part.indexOf(10, start)
				) {
					const row = state.line.complete(part.subarray(start, end));
					if (
						row &&
						typeof row.id === "string" &&
						/^[a-zA-Z0-9_-]{1,100}$/.test(row.id)
					) {
						const data = save(row);
						if (data)
							write.run(path, row.id, state.offset + end, JSON.stringify(data));
						else invalidate.run(path, row.id);
					}
					start = end + 1;
				}
				if (start > 0) {
					state.complete = state.offset + start;
					state.completeCheckpoint =
						start >= CHECKPOINT
							? Buffer.from(part.subarray(start - CHECKPOINT, start))
							: Buffer.concat([
									state.checkpoint,
									part.subarray(0, start),
								]).subarray(-CHECKPOINT);
				}
				state.line.append(part.subarray(start));
				state.offset += bytesRead;
				state.checkpoint =
					bytesRead >= CHECKPOINT
						? Buffer.from(part.subarray(-CHECKPOINT))
						: Buffer.concat([state.checkpoint, part]).subarray(-CHECKPOINT);
			}
			state.mtime = st.mtimeMs;
			state.ctime = st.ctimeMs;
			// A cold reader resumes at the last complete row. Native text from an
			// unfinished record stays only in the bounded in-memory parser.
			this.db
				.prepare(
					"INSERT OR REPLACE INTO pi_child_offsets VALUES(?,?,?,?,?,?,?,?)",
				)
				.run(
					path,
					state.dev,
					state.ino,
					state.mtime,
					state.ctime,
					state.complete,
					state.head.subarray(0, state.complete),
					state.completeCheckpoint,
				);
		} catch (e) {
			this.progress.delete(path);
			this.db.prepare("DELETE FROM pi_child_offsets WHERE path=?").run(path);
			throw e;
		}
	}
	records(path: string, key?: string) {
		const rows = key
			? this.db
					.prepare(
						"SELECT metadata FROM pi_child_journal WHERE path=? AND key=?",
					)
					.all(path, key)
			: this.db
					.prepare(
						"SELECT metadata FROM pi_child_journal WHERE path=? ORDER BY position DESC LIMIT 200",
					)
					.all(path);
		return rows.map((r) => JSON.parse(String(r.metadata)));
	}
}
