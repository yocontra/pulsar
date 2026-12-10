import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
	bindingFor,
	eventToBinding,
	hasCustomBindings,
	KEYBINDINGS_KEY,
	matchesBinding,
	normalizeCombo,
	resetAllBindings,
	resetBinding,
	setBinding,
} from "../src/lib/keybindings.ts";

function installMemoryStorage() {
	const map = new Map<string, string>();
	const storage = {
		getItem: (k: string) => map.get(k) ?? null,
		setItem: (k: string, v: string) => void map.set(k, v),
		removeItem: (k: string) => void map.delete(k),
		clear: () => void map.clear(),
	};
	Object.defineProperty(globalThis, "localStorage", {
		value: storage,
		configurable: true,
	});
	return map;
}

describe("M8 keybindings registry", () => {
	let prevStorage: PropertyDescriptor | undefined;
	let mem: Map<string, string>;

	beforeEach(() => {
		prevStorage = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
		mem = installMemoryStorage();
		resetAllBindings();
	});

	afterEach(() => {
		resetAllBindings();
		if (prevStorage) {
			Object.defineProperty(globalThis, "localStorage", prevStorage);
		} else {
			delete (globalThis as { localStorage?: unknown }).localStorage;
		}
	});

	test("normalizes combinations into canonical modifier order", () => {
		expect(normalizeCombo(["k", "Shift", "Cmd"])).toEqual([
			"mod",
			"shift",
			"K",
		]);
		expect(normalizeCombo(["option", "alt", "n"])).toEqual(["alt", "N"]);
		expect(normalizeCombo(["Shift"])).toEqual([]);
	});

	test("matches events including macOS Option+letter code fallback and shifted symbols", () => {
		expect(matchesBinding({ key: "k", metaKey: true }, ["mod", "K"])).toBe(
			true,
		);
		expect(matchesBinding({ key: "K", ctrlKey: true }, ["mod", "K"])).toBe(
			true,
		);
		expect(
			matchesBinding({ key: "K", metaKey: true, shiftKey: true }, ["mod", "K"]),
		).toBe(false);
		expect(
			matchesBinding({ key: "˜", code: "KeyN", metaKey: true, altKey: true }, [
				"mod",
				"alt",
				"N",
			]),
		).toBe(true);
		expect(matchesBinding({ key: "?", shiftKey: true }, ["?"])).toBe(true);
		expect(matchesBinding({ key: "F6" }, ["F6"])).toBe(true);
	});

	test("eventToBinding captures real combos and ignores lone modifiers", () => {
		expect(eventToBinding({ key: "Shift", shiftKey: true })).toBeNull();
		expect(eventToBinding({ key: "Meta", metaKey: true })).toBeNull();
		expect(eventToBinding({ key: "m", altKey: true, shiftKey: true })).toEqual([
			"alt",
			"shift",
			"M",
		]);
		expect(eventToBinding({ key: "Dead", code: "KeyN", altKey: true })).toEqual(
			["alt", "N"],
		);
	});

	test("remapping persists, clears conflicting actions, and resets cleanly", () => {
		expect(hasCustomBindings()).toBe(false);
		expect(bindingFor("broadcast")).toEqual(["mod", "shift", "B"]);

		// Assign palette's default combo to broadcast -> palette becomes unbound ([])
		setBinding("broadcast", ["mod", "K"]);
		expect(hasCustomBindings()).toBe(true);
		expect(bindingFor("broadcast")).toEqual(["mod", "K"]);
		expect(bindingFor("palette")).toEqual([]);
		expect(JSON.parse(mem.get(KEYBINDINGS_KEY) ?? "{}")).toMatchObject({
			broadcast: ["mod", "K"],
			palette: [],
		});

		resetBinding("palette");
		expect(bindingFor("palette")).toEqual(["mod", "K"]);

		resetAllBindings();
		expect(hasCustomBindings()).toBe(false);
		expect(mem.has(KEYBINDINGS_KEY)).toBe(false);
		expect(bindingFor("broadcast")).toEqual(["mod", "shift", "B"]);
	});
});
