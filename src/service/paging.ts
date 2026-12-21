import { randomBytes } from "node:crypto";
import { fail } from "../rpc.ts";

export type StablePage<T> = {
	items: T[];
	total: number;
	nextCursor: string | null;
};

export function encodeCursor(offset: number): string {
	return Buffer.from(`o${offset}`).toString("base64url");
}

export function decodeCursor(cursor: string | undefined | null): number {
	return parseCursor(cursor).offset;
}

function parseCursor(cursor: string | undefined | null): {
	token: string | null;
	offset: number;
} {
	if (!cursor) return { token: null, offset: 0 };
	const text = Buffer.from(cursor, "base64url").toString();
	const m = /^(?:s([0-9a-f]{16})\.|o)(\d{1,9})$/.exec(text);
	if (!m) fail("bad_request", "bad cursor");
	return { token: m[1] ?? null, offset: Number(m[2]) };
}

const snapshotCursor = (token: string, offset: number) =>
	Buffer.from(`s${token}.${offset}`).toString("base64url");

type Snapshot = { scope: string; ids: string[]; known: Set<string> };

// The order a client saw on its first page, so later pages follow it even
// when the live sort (recent activity) has moved nodes since.
const snapshots = new Map<string, Snapshot>();
const SNAPSHOT_CAP = 256;

/**
 * Pages over a list whose order can change between requests. The first page
 * records the order; cursors from it page through that order. Nodes that
 * appear later go after the recorded ones and nodes that left are dropped,
 * so a client walking the cursors gets every node once. Legacy `o<N>`
 * cursors and forgotten snapshots fall back to offsets over the live order.
 */
export function stablePage<T>(
	all: T[],
	idOf: (item: T) => string,
	scope: string,
	cursor: string | undefined | null,
	limit: number,
): StablePage<T> {
	const { token, offset } = parseCursor(cursor);
	const snap = token ? snapshots.get(token) : undefined;
	if (token && snap?.scope === scope) {
		snapshots.delete(token);
		snapshots.set(token, snap);
		const byId = new Map(all.map((item) => [idOf(item), item]));
		for (const id of byId.keys())
			if (!snap.known.has(id)) {
				snap.known.add(id);
				snap.ids.push(id);
			}
		const ids = snap.ids.slice(offset, offset + limit);
		const next = offset + ids.length;
		return {
			items: ids.flatMap((id) => byId.get(id) ?? []),
			total: all.length,
			nextCursor: next < snap.ids.length ? snapshotCursor(token, next) : null,
		};
	}
	const items = all.slice(offset, offset + limit);
	const next = offset + items.length;
	if (next >= all.length) return { items, total: all.length, nextCursor: null };
	const ids = all.map(idOf);
	const fresh = randomBytes(8).toString("hex");
	snapshots.set(fresh, { scope, ids, known: new Set(ids) });
	if (snapshots.size > SNAPSHOT_CAP)
		snapshots.delete(snapshots.keys().next().value!);
	return { items, total: all.length, nextCursor: snapshotCursor(fresh, next) };
}
