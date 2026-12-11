import { lstat, realpath, stat } from "node:fs/promises";
import { createServer, type Server, type Socket } from "node:net";
import { isAbsolute, relative, sep } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { openReadOnlyDb, withReadOnlyDb } from "../sqlite.ts";
import { BoundedMap } from "../util.ts";
import type { FoundSubagent } from "./types.ts";

export const MAX_CHILDREN = 200;

export { withReadOnlyDb };

/** Opens a read-only SQLite DB, runs an async callback, and always closes it. */
export async function withReadOnlyDbAsync<T>(
	path: string,
	fn: (db: DatabaseSync) => Promise<T>,
): Promise<T> {
	const db = openReadOnlyDb(path);
	try {
		return await fn(db);
	} finally {
		db.close();
	}
}

export const rec = (v: unknown): Record<string, unknown> | null =>
	v !== null && typeof v === "object" && !Array.isArray(v)
		? (v as Record<string, unknown>)
		: null;

export const str = (v: unknown): string | undefined =>
	typeof v === "string" ? v : undefined;

export const fin = (v: unknown): number | undefined =>
	typeof v === "number" && Number.isFinite(v) ? v : undefined;

export const num = (v: unknown): number => fin(v) ?? 0;

export const oneLine = (text: string): string =>
	text.replace(/\s+/g, " ").trim();

export const textTrimmed = (v: unknown, max: number): string | null =>
	typeof v === "string" ? oneLine(v).slice(0, max) || null : null;

export function epochMs(v: unknown): number {
	const n = Number(v);
	return !Number.isFinite(n) || n <= 0 ? 0 : n < 1e12 ? n * 1000 : n;
}

export const statOrNull = (path: string) => stat(path).catch(() => null);
export const lstatOrNull = (path: string) => lstat(path).catch(() => null);
export const realpathOrNull = (path: string) =>
	realpath(path).catch(() => null);
export const isFile = async (path: string) =>
	(await statOrNull(path))?.isFile() ?? false;

export function parseJsonRec(raw: string): Record<string, unknown> | null {
	try {
		return rec(JSON.parse(raw));
	} catch {
		return null;
	}
}

export function isPathInside(root: string, target: string): boolean {
	const rel = relative(root, target);
	return rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

/** Cache keyed by file path and validated against file `(size, mtimeMs)`. */
export class StatCache<T> {
	private readonly entries: BoundedMap<
		string,
		{ size: number; mtimeMs: number; value: T }
	>;

	constructor(maxEntries = 1000) {
		this.entries = new BoundedMap(maxEntries);
	}

	get(file: string, st: { size: number; mtimeMs: number }): T | undefined {
		const hit = this.entries.get(file);
		return hit && hit.size === st.size && hit.mtimeMs === st.mtimeMs
			? hit.value
			: undefined;
	}

	set(file: string, st: { size: number; mtimeMs: number }, value: T): T {
		this.entries.set(file, { size: st.size, mtimeMs: st.mtimeMs, value });
		return value;
	}

	async getOrLoad(
		file: string,
		st: { size: number; mtimeMs: number },
		load: () => Promise<T>,
	): Promise<T> {
		return this.get(file, st) ?? this.set(file, st, await load());
	}
}

/** TTL cache for both positive hits and negative misses. */
export class TtlMissCache<K, V> {
	private readonly entries: BoundedMap<K, { expiresAt: number; value: V }>;
	private readonly ttlMs: number;

	constructor(ttlMs: number, maxEntries = 1000) {
		this.ttlMs = ttlMs;
		this.entries = new BoundedMap(maxEntries);
	}

	get(key: K, now = Date.now()): V | undefined {
		const hit = this.entries.get(key);
		if (!hit) return undefined;
		if (hit.expiresAt <= now) {
			this.entries.delete(key);
			return undefined;
		}
		return hit.value;
	}

	set(key: K, value: V, now = Date.now()): V {
		this.entries.set(key, { expiresAt: now + this.ttlMs, value });
		return value;
	}

	delete(key: K) {
		this.entries.delete(key);
	}

	clear() {
		this.entries.clear();
	}
}

export interface IpcServerHandle {
	server: Server;
	sockets: Set<Socket>;
	close(): Promise<void>;
}

/** Binds a Unix socket IPC server with bounded connections, timeout, and cleanup. */
export async function listenIpcServer(
	path: string,
	onSocket: (socket: Socket) => void,
	opts?: {
		maxConnections?: number;
		maxTracked?: number;
		timeoutMs?: number;
		onClose?: (socket: Socket) => void;
	},
): Promise<IpcServerHandle> {
	const sockets = new Set<Socket>();
	const server = createServer((socket) => {
		if (opts?.maxTracked && sockets.size >= opts.maxTracked) {
			socket.destroy();
			return;
		}
		sockets.add(socket);
		socket.on("error", () => {});
		if (opts?.timeoutMs)
			socket.setTimeout(opts.timeoutMs, () => socket.destroy());
		socket.once("close", () => {
			sockets.delete(socket);
			opts?.onClose?.(socket);
		});
		onSocket(socket);
	});
	if (opts?.maxConnections) server.maxConnections = opts.maxConnections;
	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(path, () => {
			server.off("error", reject);
			resolve();
		});
	});
	return {
		server,
		sockets,
		close: () =>
			new Promise<void>((resolve) => {
				for (const s of sockets) s.destroy();
				sockets.clear();
				server.close(() => resolve());
			}),
	};
}

export function subagentRow(
	fields: Omit<
		FoundSubagent,
		| "agentType"
		| "description"
		| "callId"
		| "parentKey"
		| "sessionId"
		| "model"
		| "file"
	> &
		Partial<
			Pick<
				FoundSubagent,
				| "agentType"
				| "description"
				| "callId"
				| "parentKey"
				| "sessionId"
				| "model"
				| "file"
			>
		>,
): FoundSubagent {
	return {
		agentType: null,
		description: null,
		callId: null,
		parentKey: null,
		sessionId: null,
		model: null,
		file: null,
		...fields,
	};
}

export function sortSubagentRows(
	rows: FoundSubagent[],
	limit = MAX_CHILDREN,
): FoundSubagent[] {
	return rows
		.sort(
			(a, b) =>
				Number(a.state === "done") - Number(b.state === "done") ||
				b.updatedAt - a.updatedAt,
		)
		.slice(0, limit);
}
