import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RpcError } from "../src/rpc.ts";
import {
	MAX_PREFERENCE_VALUE_BYTES,
	UserPreferences,
} from "../src/service/preferences.ts";
import { Store } from "../src/store.ts";
import { createHttpRig } from "./http-harness.ts";

describe("UserPreferences unit tests", () => {
	const dirs: string[] = [];
	const openStore = () => {
		const dir = mkdtempSync(join(tmpdir(), "pulsar-prefs-"));
		dirs.push(dir);
		return new Store(join(dir, "test.db"));
	};

	afterEach(() => {
		while (dirs.length) {
			rmSync(dirs.pop()!, { recursive: true, force: true });
		}
	});

	test("CRUD operations isolate per principal and round-trip JSON values", () => {
		let now = 10_000;
		const store = openStore();
		const prefs = new UserPreferences(store, { now: () => now });

		expect(prefs.get("alice", "ui.theme")).toBeNull();
		expect(prefs.getAll("alice")).toEqual({});

		const saved = prefs.set("alice", "ui.theme", "dark");
		expect(saved).toEqual({
			key: "ui.theme",
			value: "dark",
			updatedAt: 10_000,
		});

		now = 20_000;
		prefs.set("alice", "layout.sidebar", { open: true, width: 280 });
		prefs.set("bob", "ui.theme", "light");

		expect(prefs.getAll("alice")).toEqual({
			"layout.sidebar": { open: true, width: 280 },
			"ui.theme": "dark",
		});
		expect(prefs.getAll("bob")).toEqual({ "ui.theme": "light" });

		// Remove only affects that principal
		expect(prefs.remove("alice", "ui.theme")).toBe(true);
		expect(prefs.remove("alice", "ui.theme")).toBe(false);
		expect(prefs.get("alice", "ui.theme")).toBeNull();
		expect(prefs.get("bob", "ui.theme")?.value).toBe("light");
		store.close();
	});

	test("validates key format and 64 KB JSON size bound", () => {
		const store = openStore();
		const prefs = new UserPreferences(store);

		for (const badKey of [
			"",
			"UpperCase",
			"1starts-with-digit",
			"has space",
			"bad/slash",
			"a".repeat(65),
		]) {
			expect(() => prefs.set("alice", badKey, true)).toThrow(RpcError);
		}

		// Valid boundary key (64 chars)
		const maxKey = `a${"b".repeat(63)}`;
		expect(prefs.set("alice", maxKey, null).value).toBeNull();

		// Undefined rejected
		expect(() => prefs.set("alice", "k", undefined)).toThrow(RpcError);

		// Oversized value rejected with too_large
		const big = "x".repeat(MAX_PREFERENCE_VALUE_BYTES);
		let caught: unknown;
		try {
			prefs.set("alice", "big.value", big);
		} catch (e) {
			caught = e;
		}
		expect(caught).toBeInstanceOf(RpcError);
		expect((caught as RpcError).code).toBe("too_large");
		store.close();
	});
});

describe("UserPreferences HTTP integration", () => {
	test("GET/PUT/DELETE /api/v1/preferences work end to end", async () => {
		const rig = await createHttpRig({ owner: "owner@example.com" });
		try {
			const initial = await rig.json<{ preferences: Record<string, unknown> }>(
				"/preferences",
			);
			expect(initial.status).toBe(200);
			expect(initial.body.preferences).toEqual({});

			const missing = await rig.json("/preferences/ui.theme");
			expect(missing.status).toBe(404);

			const putRes = await rig.json<{
				key: string;
				value: unknown;
				updatedAt: number;
			}>("/preferences/ui.theme", {
				method: "PUT",
				body: JSON.stringify({ value: { mode: "dark", compact: true } }),
			});
			expect(putRes.status).toBe(200);
			expect(putRes.body.key).toBe("ui.theme");
			expect(putRes.body.value).toEqual({ mode: "dark", compact: true });

			const getOne = await rig.json<{ value: unknown }>(
				"/preferences/ui.theme",
			);
			expect(getOne.status).toBe(200);
			expect(getOne.body.value).toEqual({ mode: "dark", compact: true });

			const getAll = await rig.json<{ preferences: Record<string, unknown> }>(
				"/preferences",
			);
			expect(getAll.body.preferences).toEqual({
				"ui.theme": { mode: "dark", compact: true },
			});

			const badKey = await rig.json("/preferences/BAD_KEY", {
				method: "PUT",
				body: JSON.stringify({ value: 1 }),
			});
			expect(badKey.status).toBe(400);

			const tooLarge = await rig.json("/preferences/too.big", {
				method: "PUT",
				body: JSON.stringify({ value: "z".repeat(MAX_PREFERENCE_VALUE_BYTES) }),
			});
			expect(tooLarge.status).toBe(413);

			const del = await rig.json<{ ok: boolean; removed: boolean }>(
				"/preferences/ui.theme",
				{ method: "DELETE" },
			);
			expect(del.status).toBe(200);
			expect(del.body.removed).toBe(true);

			const afterDel = await rig.json("/preferences/ui.theme");
			expect(afterDel.status).toBe(404);
		} finally {
			await rig.close();
		}
	});
});
