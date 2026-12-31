import "./window-shim.ts";
import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";

const g = globalThis as Record<string, unknown>;
const saved = {
	addEventListener: g.addEventListener,
	localStorage: g.localStorage,
	__pulsarReload: g.__pulsarReload,
};
const listeners = new Map<string, () => void>();
g.addEventListener = (type: string, fn: () => void) => listeners.set(type, fn);
g.localStorage ??= {
	getItem: () => null,
	setItem: () => {},
	removeItem: () => {},
};
let reloads = 0;
g.__pulsarReload = () => reloads++;

const { ApiError } = await import("../src/api/client.ts");
const store = await import("../src/lib/store.ts");
g.addEventListener = saved.addEventListener;
const chunkFailed = listeners.get("pulsar:offline");
store.setDataLayer(async () => ({
	refetchTop: () => {},
	loadMore: async () => {},
	refreshAll: async () => {},
	restoreReads: async () => {},
	startBridge: () => {},
}));

beforeEach(() => {
	reloads = 0;
});
afterEach(() => {
	store.failure.value = null;
});
afterAll(() => {
	Object.assign(g, saved);
});

test("a network error does not open the app again for a person without access", () => {
	store.handleError(new ApiError("forbidden", 403, null));
	store.handleError(new ApiError("offline", 0, null));
	expect(store.failure.value?.kind).toBe("forbidden");
});

test("Try again reloads the app for a missing file, but not for a later failure", async () => {
	chunkFailed!();
	expect(store.failure.value?.kind).toBe("offline");
	await store.retry();
	expect(reloads).toBe(1);

	// The daemon answered: the bridge clears the failure.
	store.failure.value = null;
	store.handleError(new ApiError("daemon-down", 503, null));
	await store.retry();
	expect(reloads).toBe(1);
	expect(store.failure.value).toBeNull();
});
