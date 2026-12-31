import type {
	AgentRow,
	AgentsPage,
	AttentionList,
	ListUpdate,
	Page,
	TranscriptEvent,
	TreeNode,
} from "../api/types.ts";
import { mergeHistory, mergeLive } from "./items.ts";
import { LOCAL_PREFIX, localBaseline, localHeld } from "./pending.ts";

export type ListData<T> = Page<T>;

export function applyListUpdate<T extends { id: string }>(
	held: ListData<T>,
	u: ListUpdate<T>,
	reorder?: (item: T) => boolean,
): ListData<T> {
	const changed = new Map(u.items.map((n) => [n.id, n]));
	const order = u.full ? u.items.map((n) => n.id) : u.order;
	const removed = new Set(
		u.full
			? held.nextCursor === null
				? held.items.filter((n) => !changed.has(n.id)).map((n) => n.id)
				: []
			: u.removed,
	);
	let items = held.items
		.filter((n) => !removed.has(n.id))
		// The server sends whole rows, and leaves out a field that is off.
		.map((n) => changed.get(n.id) ?? n);
	const heldIds = new Set(items.map((n) => n.id));
	const position = new Map(order.map((id, i) => [id, i]));
	let lastHeld = -1;
	for (const id of heldIds)
		lastHeld = Math.max(lastHeld, position.get(id) ?? -1);
	for (const [id, node] of changed) {
		if (heldIds.has(id)) continue;
		const at = position.get(id);
		if (at === undefined) continue;
		if (held.nextCursor !== null && at > lastHeld) continue;
		let after = -1;
		for (let i = at - 1; i >= 0 && after < 0; i--) {
			const prev = order[i]!;
			if (heldIds.has(prev)) after = items.findIndex((n) => n.id === prev);
		}
		items = [...items.slice(0, after + 1), node, ...items.slice(after + 1)];
		heldIds.add(id);
	}
	if (reorder) {
		const slots: number[] = [];
		items.forEach((n, i) => {
			if (position.has(n.id) && reorder(n)) slots.push(i);
		});
		const sorted = slots
			.map((i) => items[i]!)
			.sort((a, b) => position.get(a.id)! - position.get(b.id)!);
		if (slots.some((slot, i) => items[slot] !== sorted[i])) {
			items = [...items];
			slots.forEach((slot, i) => {
				items[slot] = sorted[i]!;
			});
		}
	}
	return { items, nextCursor: held.nextCursor, total: u.total };
}

export function patchRows<T>(
	list: T[],
	get: (item: T) => AgentRow | null | undefined,
	set: (item: T, row: AgentRow) => T,
	row: AgentRow,
): T[] {
	let hit = false;
	const next = list.map((item) => {
		const cur = get(item);
		if (!cur || cur.id !== row.id || cur === row) return item;
		hit = true;
		return set(item, row);
	});
	return hit ? next : list;
}

export const patchTreeRows = (d: ListData<TreeNode>, row: AgentRow) => {
	const items = patchRows(
		d.items,
		(n) => n.agent,
		(n, a) => ({ ...n, agent: a }),
		row,
	);
	return items === d.items ? d : { ...d, items };
};

export const patchAttentionRows = (d: AttentionList, row: AgentRow) => {
	const items = patchRows(
		d.items,
		(i) => i.agent,
		(i, a) => ({ ...i, agent: a }),
		row,
	);
	return items === d.items ? d : { ...d, items };
};

export const patchPlainRows = (d: { items: AgentRow[] }, row: AgentRow) => {
	const items = patchRows(
		d.items,
		(a) => a,
		(_, a) => a,
		row,
	);
	return items === d.items ? d : { ...d, items };
};

export interface AgentPages {
	pages: AgentsPage[];
	pageParams: (string | null)[];
}

export function applyResults(
	d: AgentPages,
	e: { items: AgentRow[]; total: number; machines: number },
): AgentPages {
	const [first, ...rest] = d.pages;
	if (!first) return d;
	return {
		...d,
		pages: [
			{ ...first, items: e.items, total: e.total, machines: e.machines },
			...rest,
		],
	};
}

export type TranscriptMissing = "unsupported" | "no_session" | "not_found";

export interface TranscriptData {
	events: TranscriptEvent[];
	cursor: string | null;
	available: boolean;
	awaitingHistory?: true;
	missing?: TranscriptMissing;
}

export function transcriptPending(d: TranscriptData | undefined): boolean {
	return (
		!!d &&
		(d.awaitingHistory === true ||
			(!d.available && d.missing !== "unsupported"))
	);
}

function availability(
	page: { available: boolean; missing?: TranscriptMissing },
	events: TranscriptEvent[],
): Pick<TranscriptData, "available" | "missing"> {
	if (page.available || events.some((e) => !isLocal(e)))
		return { available: true };
	return { available: false, missing: page.missing ?? "not_found" };
}

export { LOCAL_PREFIX };
export const isLocal = (e: TranscriptEvent) => e.id.startsWith(LOCAL_PREFIX);

export const LOCAL_TTL_MS = 10 * 60_000;

export function reconcileLocal(
	events: TranscriptEvent[],
	now = Date.now(),
	held: (id: string) => "sending" | "sent" | "failed" | null = localHeld,
	baseline: (id: string) => ReadonlySet<string> | undefined = localBaseline,
): TranscriptEvent[] {
	if (!events.some(isLocal)) return events;
	const real = events.filter(
		(e) =>
			!isLocal(e) &&
			(e.role === "user" || e.role === "peer") &&
			e.kind === "text",
	);
	const claimed = new Set(
		events
			.filter((e) => isLocal(e) && e.pulsar?.messageId)
			.map((e) => e.pulsar!.messageId!),
	);
	const used = new Set<string>();
	const next = events.filter((e) => {
		if (!isLocal(e)) return true;
		const state = held(e.id);
		if (state === "failed") return true;
		const mid = e.pulsar?.messageId;
		const byId = mid
			? real.find((r) => !used.has(r.id) && r.pulsar?.messageId === mid)
			: undefined;
		const text = e.text.trim();
		const before = baseline(e.id);
		const match =
			byId ??
			real.find(
				(r) =>
					!used.has(r.id) &&
					!before?.has(r.id) &&
					!(r.pulsar?.messageId && claimed.has(r.pulsar.messageId)) &&
					(!mid || !r.pulsar?.messageId) &&
					r.ts >= e.ts - 10_000 &&
					r.text.includes(text),
			);
		if (match) {
			used.add(match.id);
			return false;
		}
		return state === "sending" || now - e.ts <= LOCAL_TTL_MS;
	});
	return next.length === events.length ? events : next;
}

export function applyTranscriptLive(
	d: TranscriptData,
	live: TranscriptEvent[],
): TranscriptData {
	const events = reconcileLocal(mergeLive(d.events, live).events);
	return live.some((e) => !isLocal(e))
		? {
				events,
				cursor: d.cursor,
				available: true,
				...(!d.available || d.awaitingHistory
					? { awaitingHistory: true as const }
					: {}),
			}
		: { ...d, events };
}

export function applyTranscriptPage(
	d: TranscriptData | undefined,
	page: {
		events: TranscriptEvent[];
		cursor: string | null;
		available: boolean;
		missing?: TranscriptMissing;
	},
	older: boolean,
	touched?: ReadonlySet<string>,
): TranscriptData {
	let held = d?.events ?? [];
	if (!older && touched && held.length) {
		const fresh = new Map(page.events.map((e) => [e.id, e]));
		held = held.map((e) => (touched.has(e.id) ? e : (fresh.get(e.id) ?? e)));
	}
	const ids = new Set(page.events.map((e) => e.id));
	const pageStart = page.events.reduce(
		(start, ev) => Math.min(start, ev.ts),
		Infinity,
	);
	const hasReal = held.some((e) => !isLocal(e));
	const firstHistory = !d?.available || d.awaitingHistory;
	if (
		!older &&
		hasReal &&
		page.events.length &&
		// A live event during the read does not connect the window to the page.
		held.every(
			(e) =>
				isLocal(e) ||
				touched?.has(e.id) ||
				(e.ts < pageStart && !ids.has(e.id)),
		)
	)
		return {
			events: reconcileLocal(mergeHistory(held.filter(isLocal), page.events)),
			cursor: page.cursor,
			...availability(page, page.events),
		};
	const events = reconcileLocal(mergeHistory(held, page.events));
	return {
		events,
		cursor:
			page.available && (older || firstHistory)
				? page.cursor
				: (d?.cursor ?? null),
		...(d?.awaitingHistory && !page.available
			? { awaitingHistory: true as const }
			: {}),
		...availability(page, events),
	};
}
