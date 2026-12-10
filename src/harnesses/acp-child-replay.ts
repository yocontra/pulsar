import { createReadStream } from "node:fs";
import { createInterface } from "node:readline";
import type { DatabaseSync } from "node:sqlite";
import { loadSqlite } from "../sqlite.ts";
import { hash, logFile, readAcpChildren } from "./acp-child-index.ts";

/** A throwaway, disk-backed ID index for one restored provider root. Even large
 * child transcripts can be matched without loading their bodies into memory. */
export class AcpChildReplay {
	private db: DatabaseSync;
	private unreadable = new Set<string>();
	private lookup;
	private insert;
	constructor(file: string) {
		const { DatabaseSync: Db } = loadSqlite();
		this.db = new Db(file);
		this.db.exec(
			"CREATE TABLE seen (actor TEXT, event TEXT, PRIMARY KEY(actor,event)) WITHOUT ROWID",
		);
		this.insert = this.db.prepare(
			"INSERT OR IGNORE INTO seen(actor,event) VALUES(?,?)",
		);
		this.lookup = this.db.prepare(
			"SELECT 1 FROM seen WHERE actor=? AND event=?",
		);
	}
	async index(harness: string, root: string, signal: AbortSignal) {
		for (const child of await readAcpChildren(harness, root)) {
			if (signal.aborted) return;
			if (!child.sessionId) continue;
			const source = createReadStream(
				logFile(harness, root, hash(child.sessionId)),
				{ encoding: "utf8", signal },
			);
			// A missing private transcript can be recovered in full from the host.
			const lines = createInterface({ input: source, crlfDelay: Infinity });
			try {
				this.db.exec("BEGIN");
				for await (const line of lines) {
					let value: { id?: unknown } | null;
					try {
						value = JSON.parse(line);
					} catch {
						continue;
					}
					if (typeof value?.id === "string" && value.id.length <= 512)
						this.insert.run(child.sessionId, value.id);
				}
			} catch (e) {
				if (!signal.aborted && (e as NodeJS.ErrnoException).code !== "ENOENT") {
					this.unreadable.add(child.sessionId);
					console.error(
						"Unable to check the existing child transcript",
						child.sessionId,
					);
				}
			} finally {
				lines.close();
				source.destroy();
				this.db.exec("COMMIT");
			}
		}
	}
	has(actor: string, event: string) {
		return this.unreadable.has(actor) || !!this.lookup.get(actor, event);
	}
	remember(actor: string, event: string) {
		this.insert.run(actor, event);
	}
	close() {
		this.db.close();
	}
}
