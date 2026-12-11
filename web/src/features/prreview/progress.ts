import { useCallback, useSyncExternalStore } from "react";
import type { GitPrReview } from "../../api/types.ts";
import { readStorage } from "../../lib/storage.ts";

const updates = new EventTarget();
const fallback = new Map<string, string>();
const noteKey = (r: GitPrReview, part: string[]) =>
	JSON.stringify(["pulsar.pr", r.pr?.url, ...part]);

export function useReviewNote<T>(
	r: GitPrReview,
	part: string[],
	initial: T,
	durable = false,
): [T, (next: T, expected?: T) => void] {
	const key = noteKey(r, part);
	const notesEvent = noteKey(r, []);
	const subscribe = useCallback(
		(notify: () => void) => {
			const onStorage = (event: StorageEvent) => {
				if (event.key === key || event.key === null) notify();
			};
			updates.addEventListener(key, notify);
			if (durable) window.addEventListener("storage", onStorage);
			return () => {
				updates.removeEventListener(key, notify);
				if (durable) window.removeEventListener("storage", onStorage);
			};
		},
		[key, durable],
	);
	const storage = () => {
		try {
			return (
				(durable ? globalThis.localStorage : globalThis.sessionStorage) ?? null
			);
		} catch {
			return null;
		}
	};
	const getStored = () => {
		if (fallback.has(key)) return fallback.get(key) ?? null;
		return readStorage(key, storage());
	};
	const raw = useSyncExternalStore(subscribe, getStored, () => null);
	let value = initial;
	try {
		if (raw) value = JSON.parse(raw) ?? initial;
	} catch {}
	return [
		value,
		(next, expected) => {
			if (expected !== undefined && getStored() !== JSON.stringify(expected))
				return;
			const text = JSON.stringify(next);
			try {
				const target = storage();
				if (!target) throw new Error("no storage");
				target.setItem(key, text);
				fallback.delete(key);
			} catch {
				fallback.set(key, text);
			}
			updates.dispatchEvent(new Event(key));
			if (!durable) updates.dispatchEvent(new Event(notesEvent));
		},
	];
}

export function useReviewProgress(r: GitPrReview) {
	const [files, set] = useReviewNote<string[]>(
		r,
		["reviewed", r.head ?? ""],
		[],
		true,
	);
	return {
		has: (path: string) => !!r.head && files.includes(path),
		toggle: (path: string) => {
			if (r.head)
				set(
					files.includes(path)
						? files.filter((p) => p !== path)
						: [...files, path],
				);
		},
	};
}

export interface ReviewTarget {
	path: string;
	thread?: string;
}

function next<T>(values: T[], from: number, match: (value: T) => boolean) {
	for (let offset = 1; offset <= values.length; offset++) {
		const value = values[(from + offset) % values.length]!;
		if (match(value)) return value;
	}
}

export function reviewTargets(
	r: GitPrReview,
	current: ReviewTarget | null,
	reviewed: (path: string) => boolean,
) {
	const index = r.files.findIndex((f) => f.path === current?.path);
	const paths = new Set(r.files.map((f) => f.path));
	const unresolved = r.threads.filter((t) => !t.resolved && paths.has(t.path));
	const threadIndex = unresolved.findIndex((t) => t.id === current?.thread);
	const nextThread = next(
		unresolved,
		threadIndex,
		(t) => t.id !== current?.thread,
	);
	const nextFile =
		r.head &&
		next(r.files, index, (f) => !reviewed(f.path) && f.path !== current?.path);
	return {
		unresolved: nextThread
			? { path: nextThread.path, thread: nextThread.id }
			: null,
		unreviewed: nextFile ? { path: nextFile.path } : null,
	};
}

/** Draft text remains available even if GitHub removes its file or thread. */
export function useUnanchoredDrafts(r: GitPrReview) {
	const prefix = `${noteKey(r, []).slice(0, -1)},`;
	const event = noteKey(r, []);
	const subscribe = useCallback(
		(notify: () => void) => {
			updates.addEventListener(event, notify);
			return () => updates.removeEventListener(event, notify);
		},
		[event],
	);
	const raw = useSyncExternalStore(
		subscribe,
		() => {
			const held = new Map<string, string>();
			try {
				for (let i = 0; i < sessionStorage.length; i++) {
					const key = sessionStorage.key(i);
					if (key?.startsWith(prefix))
						held.set(key, sessionStorage.getItem(key) ?? "");
				}
			} catch {}
			for (const [key, value] of fallback)
				if (key.startsWith(prefix)) held.set(key, value);
			const files = new Set(r.files.map((f) => f.path));
			const threads = new Set(
				r.threads.filter((t) => files.has(t.path)).map((t) => t.id),
			);
			const out: { key: string; path: string | null; text: string }[] = [];
			for (const [key, value] of held) {
				try {
					const [, , kind, anchor] = JSON.parse(key) as string[];
					if (!anchor || (kind !== "line" && kind !== "reply")) continue;
					const { text } = JSON.parse(value) as { text?: string };
					if (
						!text ||
						(kind === "line" ? files.has(anchor) : threads.has(anchor))
					)
						continue;
					out.push({ key, path: kind === "line" ? anchor : null, text });
				} catch {}
			}
			return JSON.stringify(out);
		},
		() => "[]",
	);
	return JSON.parse(raw) as {
		key: string;
		path: string | null;
		text: string;
	}[];
}
