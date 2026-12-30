import { signal } from "../base/signals.ts";
import {
	readJsonStorage,
	removeStorage,
	writeJsonStorage,
} from "../base/storage.ts";

export type DetailLevel = 1 | 2 | 3 | 4;

export const TRANSCRIPT_DETAIL_LEVEL_KEY = "transcript.detailLevel";
export const KEYBINDINGS_OVERRIDES_KEY = "keybindings.overrides";
export const PREFERENCES_STORAGE_PREFIX = "pulsar.pref.";
export const DETAIL_LEVEL_STORAGE_KEY = "pulsar.transcript.detailLevel";

export const DETAIL_LEVEL_META: ReadonlyArray<{
	level: DetailLevel;
	label: string;
	short: string;
	description: string;
}> = [
	{
		level: 1,
		label: "Answers only",
		short: "1",
		description:
			"Answers and outputs only; hide routine tool and thinking summaries.",
	},
	{
		level: 2,
		label: "Compact",
		short: "2",
		description: "Compact “Worked for…” / action summaries (default).",
	},
	{
		level: 3,
		label: "Thinking",
		short: "3",
		description: "Show collapsible thinking blocks alongside tool steps.",
	},
	{
		level: 4,
		label: "Expanded",
		short: "4",
		description: "Thinking open and tool steps expanded inline.",
	},
];

export function normalizeDetailLevel(value: unknown): DetailLevel {
	const num = typeof value === "string" ? Number(value) : value;
	if (num === 1 || num === 2 || num === 3 || num === 4) return num;
	return 2;
}

function localPrefKey(key: string): string {
	return `${PREFERENCES_STORAGE_PREFIX}${key}`;
}

export function readLocalPreference<T>(key: string, fallback: T): T {
	const raw = readJsonStorage<unknown>(localPrefKey(key), undefined);
	return raw === undefined ? fallback : (raw as T);
}

export function writeLocalPreference<T>(key: string, value: T): void {
	writeJsonStorage(localPrefKey(key), value);
}

export function removeLocalPreference(key: string): void {
	removeStorage(localPrefKey(key));
}

function defaultFetcher(): typeof fetch | null {
	return typeof globalThis.fetch === "function"
		? globalThis.fetch.bind(globalThis)
		: null;
}

export async function loadPreference<T>(
	key: string,
	fallback: T,
	opts?: { fetcher?: typeof fetch },
): Promise<T> {
	const fetcher = opts?.fetcher ?? defaultFetcher();
	if (fetcher) {
		try {
			const res = await fetcher(
				`/api/v1/preferences/${encodeURIComponent(key)}`,
				{
					headers: { "X-Pulsar": "1" },
				},
			);
			if (res.ok) {
				const body = (await res.json()) as { value?: unknown };
				if (body && "value" in body && body.value !== undefined) {
					writeLocalPreference(key, body.value);
					return body.value as T;
				}
			}
		} catch {
			// Fall back to localStorage when offline or unavailable.
		}
	}
	return readLocalPreference(key, fallback);
}

export async function savePreference<T>(
	key: string,
	value: T,
	opts?: { fetcher?: typeof fetch },
): Promise<boolean> {
	writeLocalPreference(key, value);
	const fetcher = opts?.fetcher ?? defaultFetcher();
	if (!fetcher) return false;
	try {
		const res = await fetcher(
			`/api/v1/preferences/${encodeURIComponent(key)}`,
			{
				method: "PUT",
				headers: {
					"Content-Type": "application/json",
					"X-Pulsar": "1",
				},
				body: JSON.stringify({ value }),
			},
		);
		return res.ok;
	} catch {
		return false;
	}
}

export async function deletePreference(
	key: string,
	opts?: { fetcher?: typeof fetch },
): Promise<boolean> {
	removeLocalPreference(key);
	const fetcher = opts?.fetcher ?? defaultFetcher();
	if (!fetcher) return false;
	try {
		const res = await fetcher(
			`/api/v1/preferences/${encodeURIComponent(key)}`,
			{
				method: "DELETE",
				headers: { "X-Pulsar": "1" },
			},
		);
		return res.ok;
	} catch {
		return false;
	}
}

export async function loadAllPreferences(opts?: {
	fetcher?: typeof fetch;
}): Promise<Record<string, unknown>> {
	const fetcher = opts?.fetcher ?? defaultFetcher();
	if (!fetcher) return {};
	try {
		const res = await fetcher("/api/v1/preferences", {
			headers: { "X-Pulsar": "1" },
		});
		if (!res.ok) return {};
		const body = (await res.json()) as {
			preferences?: Record<string, unknown>;
		};
		const prefs =
			body?.preferences && typeof body.preferences === "object"
				? body.preferences
				: {};
		for (const [k, v] of Object.entries(prefs)) {
			writeLocalPreference(k, v);
		}
		return prefs;
	} catch {
		return {};
	}
}

function readInitialDetailLevel(): DetailLevel {
	const fromPref = readJsonStorage<unknown>(
		localPrefKey(TRANSCRIPT_DETAIL_LEVEL_KEY),
		undefined,
	);
	if (fromPref !== undefined) return normalizeDetailLevel(fromPref);
	const legacy = readJsonStorage<unknown>(DETAIL_LEVEL_STORAGE_KEY, undefined);
	if (legacy !== undefined) return normalizeDetailLevel(legacy);
	return 2;
}

export const detailLevel = signal<DetailLevel>(readInitialDetailLevel());

export function setDetailLevel(
	level: DetailLevel,
	opts?: { fetcher?: typeof fetch; persist?: boolean },
): void {
	const next = normalizeDetailLevel(level);
	detailLevel.value = next;
	writeJsonStorage(DETAIL_LEVEL_STORAGE_KEY, next);
	if (opts?.persist !== false) {
		void savePreference(TRANSCRIPT_DETAIL_LEVEL_KEY, next, opts);
	}
}

export async function syncPreferencesFromServer(opts?: {
	fetcher?: typeof fetch;
}): Promise<Record<string, unknown>> {
	const prefs = await loadAllPreferences(opts);
	if (TRANSCRIPT_DETAIL_LEVEL_KEY in prefs) {
		const lvl = normalizeDetailLevel(prefs[TRANSCRIPT_DETAIL_LEVEL_KEY]);
		detailLevel.value = lvl;
		writeJsonStorage(DETAIL_LEVEL_STORAGE_KEY, lvl);
	}
	return prefs;
}

export function resetPreferencesForTest(): void {
	removeStorage(DETAIL_LEVEL_STORAGE_KEY);
	removeLocalPreference(TRANSCRIPT_DETAIL_LEVEL_KEY);
	removeLocalPreference(KEYBINDINGS_OVERRIDES_KEY);
	detailLevel.value = 2;
}
