import type { QueryClient } from "@tanstack/react-query";
import { ApiError } from "../api/client.ts";
import type { Hello } from "../api/types.ts";
import {
	readJsonStorage,
	removeStorage,
	writeJsonStorage,
} from "../base/storage.ts";
import { clearSnapshot } from "../lib/snapshot.ts";
import { failure, hello } from "../lib/store.ts";
import { ownerOf } from "./outbox.ts";
import { isLocal, type TranscriptData } from "./patch.ts";

const ACCOUNT = "pulsar.cache.account.v1";
const TTL = 7 * 86400000;
const LIMIT = 24 * 1024 * 1024;
const TABLE = "resources";
const SAVE_MS = 250;
// A live transcript changes many times a minute, and each save writes all of it.
const TRANSCRIPT_SAVE_MS = 10_000;
// Only cache personal reads. Never persist proof, approval, or session data.
const reads = new Set([
	"rooms",
	"room",
	"files",
	"hosted",
	"hosted-task",
	"tree",
	"children",
	"agents",
	"count",
	"agent",
	"subagent",
	"subagents",
	"recent",
	"facets",
	"search",
	"receipts",
	"queue",
	"transcript",
	"changes",
	"changesPeek",
	"changeFile",
	"usage",
	"agentUsage",
	"usageLimits",
	"issue",
	"overlaps",
	"git",
	"subagent-history",
]);
type Row = {
	key: readonly unknown[];
	owner: string;
	at: number;
	data: unknown;
	size: number;
};
type Account = { at: number; host: Hello };
export function savedData(key: readonly unknown[], data: unknown) {
	if (
		!reads.has(String(key[0])) ||
		key.some((k) => typeof k === "string" && k.startsWith("shared:"))
	)
		return;
	if (
		key[0] === "files" &&
		(key[4] || (data as { kind?: string })?.kind === "sensitive")
	)
		return;
	if (key[0] === "transcript") {
		const t = data as TranscriptData;
		return { ...t, events: t.events.filter((e) => !isLocal(e)) };
	}
	return data;
}
function open() {
	return new Promise<IDBDatabase>((resolve, reject) => {
		const r = indexedDB.open("pulsar.reads", 1);
		r.onupgradeneeded = () =>
			r.result.createObjectStore(TABLE).createIndex("at", ["at", "size"]);
		r.onerror = r.onblocked = () => reject();
		r.onsuccess = () => resolve(r.result);
	});
}
let db: IDBDatabase | undefined;
let identity: string | null = null;
function put(row: Row) {
	if (!db || identity !== row.owner || row.size > LIMIT / 4) return;
	const table = db.transaction(TABLE, "readwrite").objectStore(TABLE);
	table.put(row, JSON.stringify(row.key));
	if (trimTimer) return;
	trimTimer = setTimeout(trim, 1000);
}
let trimTimer: ReturnType<typeof setTimeout> | undefined;
// Read only index keys during eviction, never deserialize cached blobs or conversations.
function trim() {
	trimTimer = undefined;
	if (!db) return;
	const table = db.transaction(TABLE, "readwrite").objectStore(TABLE);
	const scan = table.index("at").openKeyCursor(null, "prev");
	let size = 0;
	scan.onsuccess = () => {
		const c = scan.result;
		if (!c) return;
		const [at, bytes] = c.key as [number, number];
		size += bytes;
		if (at < Date.now() - TTL || size > LIMIT) table.delete(c.primaryKey);
		c.continue();
	};
}
const MEDIA_LIMIT = 32 * 1024 * 1024;
const media = new Map<string, Blob>();
let mediaSize = 0;
let mediaCleared = 0;
function clearMedia() {
	media.clear();
	mediaSize = 0;
	mediaCleared++;
}
/** Media this page already loaded. It stays in memory only, up to a byte limit. */
export function heldMedia(url: string) {
	const blob = media.get(url);
	if (blob) {
		media.delete(url);
		media.set(url, blob);
	}
	return blob;
}
function holdMedia(url: string, blob: Blob) {
	// One large PDF must not push out every image.
	if (blob.size > MEDIA_LIMIT / 2) return;
	mediaSize += blob.size - (media.get(url)?.size ?? 0);
	media.delete(url);
	media.set(url, blob);
	for (const [oldest, { size }] of media) {
		if (mediaSize <= MEDIA_LIMIT) break;
		media.delete(oldest);
		mediaSize -= size;
	}
}
/** Call before a download. A download that ends after forget() saves nothing. */
export function mediaSaver() {
	const cleared = mediaCleared;
	return (url: string, blob: Blob) => {
		if (cleared !== mediaCleared) return;
		holdMedia(url, blob);
		saveMedia(url, blob);
	};
}
function saveMedia(url: string, blob: Blob) {
	if (!identity) return;
	try {
		put({
			owner: identity,
			at: Date.now(),
			key: ["media", url],
			data: blob,
			size: blob.size,
		});
	} catch {}
}
export async function savedMedia(url: string) {
	if (!db || !identity) return;
	return new Promise<Blob | undefined>((resolve) => {
		const r = db!
			.transaction(TABLE)
			.objectStore(TABLE)
			.get(JSON.stringify(["media", url]));
		r.onerror = () => resolve(undefined);
		r.onsuccess = () =>
			resolve(
				r.result?.owner === identity && r.result.at > Date.now() - TTL
					? r.result.data
					: undefined,
			);
	});
}

export async function startSaved(client: QueryClient) {
	const saved = readJsonStorage<Account | null>(ACCOUNT, null);
	if (saved?.host && saved.at > Date.now() - TTL && !saved.host.sharedAccess) {
		identity = ownerOf(saved.host);
		if (identity && (!hello.peek() || ownerOf(hello.peek()) !== identity))
			hello.value = saved.host;
	}
	const pending = new Map<
		string,
		{ timer: ReturnType<typeof setTimeout>; save: () => void }
	>();
	const drop = (hash: string) => {
		clearTimeout(pending.get(hash)?.timer);
		pending.delete(hash);
	};
	const flush = () => {
		for (const [hash, { save }] of [...pending]) {
			drop(hash);
			save();
		}
	};
	addEventListener("pagehide", flush);
	document.addEventListener("visibilitychange", () => {
		if (document.hidden) flush();
	});
	const forget = () => {
		// The same operator can come back before a timer ends.
		for (const hash of [...pending.keys()]) drop(hash);
		identity = null;
		clearMedia();
		removeStorage(ACCOUNT);
		clearSnapshot();
		db?.transaction(TABLE, "readwrite").objectStore(TABLE).clear();
	};
	failure.subscribe(() => {
		if (failure.peek()?.kind === "forbidden") {
			forget();
			client.removeQueries({
				predicate: (q) => reads.has(String(q.queryKey[0])),
			});
		}
	});
	const savedAt = new WeakMap<object, number>();
	const cache = client.getQueryCache();
	cache.subscribe((event) => {
		if (event.type === "removed") drop(event.query.queryHash);
		if (event.type !== "updated") return;
		const q = event.query;
		const { data, status, error } = q.state;
		if (
			event.action.type === "error" &&
			error instanceof ApiError &&
			[401, 403, 404].includes(error.status)
		) {
			drop(q.queryHash);
			db?.transaction(TABLE, "readwrite")
				.objectStore(TABLE)
				.delete(JSON.stringify(q.queryKey));
			return;
		}
		if (event.action.type !== "success" || status !== "success") return;
		if (q.queryKey[0] === "hello") {
			const h = data as Hello;
			const owner = ownerOf(h);
			if (identity && owner !== identity) {
				forget();
				client.removeQueries({ predicate: (x) => x !== q });
				location.reload();
				return;
			}
			if (h.sharedAccess || !owner) {
				forget();
				return;
			}
			identity = owner;
			const { session: _, ...host } = h;
			writeJsonStorage(ACCOUNT, { at: Date.now(), host });
			return;
		}
		const owner = identity;
		if (
			q.state.dataUpdatedAt === 1 ||
			!owner ||
			!db ||
			!reads.has(String(q.queryKey[0])) ||
			pending.has(q.queryHash)
		)
			return;
		// Coalesce streamed deltas, and never write a local optimistic bubble.
		const save = () => {
			// A refetch that failed keeps the data. Lost access drops this save.
			if (owner !== identity || q.state.data === undefined) return;
			try {
				const data = savedData(q.queryKey, q.state.data);
				if (data === undefined) return;
				savedAt.set(q, Date.now());
				put({
					key: q.queryKey,
					owner,
					at: q.state.dataUpdatedAt,
					data,
					size: JSON.stringify(data).length * 2,
				});
			} catch {}
		};
		// A throttle, not a debounce: a busy session must still save.
		const wait =
			q.queryKey[0] === "transcript"
				? (savedAt.get(q) ?? 0) + TRANSCRIPT_SAVE_MS - Date.now()
				: 0;
		pending.set(q.queryHash, {
			save,
			timer: setTimeout(
				() => {
					pending.delete(q.queryHash);
					save();
				},
				Math.min(TRANSCRIPT_SAVE_MS, Math.max(SAVE_MS, wait)),
			),
		});
	});
	try {
		db = await open();
		if (!identity) {
			db.transaction(TABLE, "readwrite").objectStore(TABLE).clear();
			return;
		}
		const table = db.transaction(TABLE, "readwrite").objectStore(TABLE);
		const scan = table.index("at").openCursor(null, "prev");
		scan.onsuccess = () => {
			const c = scan.result;
			if (!c) return;
			const row = c.value as Row;
			const error = client.getQueryState(row.key)?.error;
			if (row.owner !== identity || row.at < Date.now() - TTL) c.delete();
			else if (
				row.key[0] !== "media" &&
				reads.has(String(row.key[0])) &&
				!client.getQueryData(row.key) &&
				!(error instanceof ApiError && [401, 403, 404].includes(error.status))
			) {
				// Hydration must not extend retention or make stale reads look fresh.
				client.setQueryData(row.key, row.data, { updatedAt: 1 });
			}
			c.continue();
		};
	} catch {
		/* Private browsing can disable IndexedDB. Keep online reads working. */
	}
}
