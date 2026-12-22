import "./window-shim.ts";
import { afterAll, beforeAll, beforeEach, expect, jest, test } from "bun:test";
import { QueryClient } from "@tanstack/react-query";
import { ApiError } from "../src/api/client.ts";
import type { Hello } from "../src/api/types.ts";
import { keys } from "../src/data/keys.ts";
import type { TranscriptData } from "../src/data/patch.ts";
import { failure } from "../src/lib/store.ts";
import { makeTranscriptEvent as ev } from "./helpers.tsx";

type Row = { key: unknown[]; data: TranscriptData; size: number };
const rows = new Map<string, Row>();
let puts: Row[] = [];
const cursor = () => {
	const r: { onsuccess?: () => void; result: null } = { result: null };
	queueMicrotask(() => r.onsuccess?.());
	return r;
};
const table = {
	put: (row: Row, key: string) => {
		rows.set(key, structuredClone(row));
		puts.push(row);
	},
	delete: (key: string) => rows.delete(key),
	clear: () => rows.clear(),
	index: () => ({ openCursor: cursor, openKeyCursor: cursor }),
};
const page = Object.assign(new EventTarget(), { hidden: false });
const g = globalThis as Record<string, unknown>;
const real = { indexedDB: g.indexedDB, document: g.document };
const client = new QueryClient();
let startSaved: typeof import("../src/data/saved.ts").startSaved;
let heldMedia: typeof import("../src/data/saved.ts").heldMedia;
let mediaSaver: typeof import("../src/data/saved.ts").mediaSaver;
const owner = {
	machineId: "m1",
	you: { login: "op@example.com" },
} as unknown as Hello;
const key = keys.transcript("a");
const id = JSON.stringify(key);
const show = (n: number) =>
	client.setQueryData<TranscriptData>(key, {
		events: Array.from({ length: n }, (_, i) => ev(`e${i}`, i)),
		cursor: "c",
		available: true,
	});
const saved = () => rows.get(id)?.data.events.length;
const hide = () => {
	page.hidden = true;
	page.dispatchEvent(new Event("visibilitychange"));
	page.hidden = false;
};

beforeAll(async () => {
	g.document = page;
	g.indexedDB = {
		open: () => {
			const r = {
				result: { transaction: () => ({ objectStore: () => table }) },
				onsuccess: () => {},
			};
			queueMicrotask(() => r.onsuccess());
			return r;
		},
	};
	({ startSaved, heldMedia, mediaSaver } = await import(
		"../src/data/saved.ts"
	));
	await startSaved(client);
	jest.useFakeTimers();
});
beforeEach(() => {
	client.setQueryData(keys.hello(), owner);
	client.removeQueries({ queryKey: key });
	rows.clear();
	puts = [];
});
afterAll(() => {
	jest.useRealTimers();
	Object.assign(g, real);
});

test("a busy transcript saves on a fixed interval, not on each update", () => {
	for (let i = 1; i <= 240; i++) {
		show(i);
		jest.advanceTimersByTime(250);
	}
	// 60 s of updates: the first save, then one in 10 s.
	expect(puts.length).toBeGreaterThanOrEqual(6);
	expect(puts.length).toBeLessThanOrEqual(7);
	expect(puts.at(-1)!.size).toBe(JSON.stringify(puts.at(-1)!.data).length * 2);
	jest.advanceTimersByTime(10_000);
	expect(saved()).toBe(240);
	expect(rows.get(id)!.data.cursor).toBe("c");
});

test("small reads keep the short delay", () => {
	const recent = JSON.stringify(keys.recent());
	client.setQueryData(keys.recent(), { items: [] });
	jest.advanceTimersByTime(250);
	client.setQueryData(keys.recent(), { items: [1] });
	jest.advanceTimersByTime(250);
	expect(puts.length).toBe(2);
	expect(rows.has(recent)).toBe(true);
});

test("a hidden or closed page saves at once", () => {
	show(1);
	jest.advanceTimersByTime(250);
	show(2);
	hide();
	expect(saved()).toBe(2);
	show(3);
	dispatchEvent(new Event("pagehide"));
	expect(saved()).toBe(3);
	jest.advanceTimersByTime(20_000);
	expect(puts.length).toBe(3);
});

test("a failed refetch does not lose the pending save", async () => {
	show(1);
	jest.advanceTimersByTime(250);
	show(2);
	const failed = (e: Error) =>
		client
			.fetchQuery({
				queryKey: key,
				retry: false,
				staleTime: 0,
				queryFn: () => Promise.reject(e),
			})
			.catch(() => {});
	await failed(new Error("offline"));
	hide();
	expect(saved()).toBe(2);

	show(3);
	await failed(new ApiError("http", 403, null));
	hide();
	jest.advanceTimersByTime(20_000);
	expect(saved()).toBeUndefined();
});

test("a pending save never restores data that was cleared", () => {
	show(1);
	jest.advanceTimersByTime(250);
	show(2);
	failure.value = { kind: "forbidden" } as typeof failure.value;
	expect(rows.size).toBe(0);
	// The same operator is back before the timer ends.
	failure.value = null;
	client.setQueryData(keys.hello(), owner);
	hide();
	jest.advanceTimersByTime(20_000);
	expect(rows.size).toBe(0);
	expect(puts.length).toBe(1);
});

test("held media stays under its byte limit and is cleared with the rest", () => {
	const MB = 1024 * 1024;
	const image = (n: number) =>
		new Blob([new Uint8Array(n * MB)], { type: "image/png" });
	mediaSaver()("a", image(10));
	mediaSaver()("b", image(10));
	mediaSaver()("b", image(10));
	mediaSaver()("c", image(10));
	expect(heldMedia("a")?.size).toBe(10 * MB);
	// "b" is now the oldest.
	mediaSaver()("d", image(10));
	expect(["a", "b", "c", "d"].filter((u) => heldMedia(u))).toEqual([
		"a",
		"c",
		"d",
	]);

	const late = mediaSaver();
	failure.value = { kind: "forbidden" } as typeof failure.value;
	failure.value = null;
	client.setQueryData(keys.hello(), owner);
	late("e", image(1));
	expect(["a", "c", "d", "e"].filter((u) => heldMedia(u))).toEqual([]);
	expect(rows.size).toBe(0);
});
