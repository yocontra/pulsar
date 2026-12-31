import { afterAll, beforeEach, expect, test } from "bun:test";

const g = globalThis as Record<string, unknown>;
const saved = { fetch: g.fetch, localStorage: g.localStorage };
const items = new Map<string, string>();
g.localStorage = {
	getItem: (k: string) => items.get(k) ?? null,
	setItem: (k: string, v: string) => void items.set(k, v),
	removeItem: (k: string) => void items.delete(k),
};
afterAll(() => {
	g.fetch = saved.fetch;
	g.localStorage = saved.localStorage;
});

const {
	detailLevel,
	KEYBINDINGS_OVERRIDES_KEY: KEYS,
	loadAllPreferences,
	resetPreferencesForTest,
	setDetailLevel,
	syncPreferencesFromServer,
} = await import("../src/lib/preferences.ts");
const { bindingFor, resetAllBindings, setBinding } = await import(
	"../src/lib/keybindings.ts"
);

let online = true;
let server: Record<string, unknown> = {};
const tick = () => new Promise((ok) => setTimeout(ok, 5));
beforeEach(async () => {
	online = true;
	server = {};
	g.fetch = async (url: string, init?: RequestInit) => {
		if (!online) throw new TypeError("offline");
		const key = decodeURIComponent(url.split("/preferences/")[1] ?? "");
		if (init?.method === "PUT")
			server[key] = JSON.parse(String(init.body)).value;
		else if (init?.method === "DELETE") delete server[key];
		return Response.json({ preferences: { ...server } });
	};
	resetAllBindings();
	await tick();
	items.clear();
	resetPreferencesForTest();
});

test("changes made offline survive the next sync and reach the server", async () => {
	setBinding("help", ["mod", "shift", "9"]);
	setDetailLevel(3);
	await tick();
	expect(server[KEYS]).toEqual({ help: ["mod", "shift", "9"] });

	online = false;
	setBinding("help", ["mod", "shift", "8"]);
	setDetailLevel(4);
	await tick();
	online = true;
	const prefs = await syncPreferencesFromServer();
	expect(prefs[KEYS]).toEqual({ help: ["mod", "shift", "8"] });
	expect(detailLevel.value).toBe(4);
	await tick();
	expect(server).toEqual({
		[KEYS]: { help: ["mod", "shift", "8"] },
		"transcript.detailLevel": 4,
	});

	server[KEYS] = { help: ["mod", "shift", "7"] };
	expect((await syncPreferencesFromServer())[KEYS]).toEqual({
		help: ["mod", "shift", "7"],
	});
});

test("a reset made offline is not undone by the next sync", async () => {
	setBinding("help", ["mod", "shift", "9"]);
	await tick();
	online = false;
	resetAllBindings();
	await tick();
	online = true;
	expect(KEYS in (await loadAllPreferences())).toBe(false);
	await tick();
	expect(server).toEqual({});
});

test("an old answer does not replace a change made while it was on its way", async () => {
	setBinding("help", ["mod", "shift", "9"]);
	await tick();
	const old = { ...server };
	const answer = Promise.withResolvers<void>();
	const real = g.fetch as typeof fetch;
	g.fetch = (async (url: string, init?: RequestInit) => {
		if (init?.method) return real(url, init);
		await answer.promise;
		return Response.json({ preferences: old });
	}) as unknown as typeof fetch;
	const read = loadAllPreferences();
	setBinding("help", ["mod", "shift", "8"]);
	await tick();
	answer.resolve();
	expect((await read)[KEYS] ?? { help: ["mod", "shift", "8"] }).toEqual({
		help: ["mod", "shift", "8"],
	});
	expect(bindingFor("help")).toEqual(["mod", "shift", "8"]);
	expect(JSON.parse(items.get(`pulsar.pref.${KEYS}`)!)).toEqual({
		help: ["mod", "shift", "8"],
	});
});
