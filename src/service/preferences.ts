import { fail } from "../rpc.ts";
import type { Store } from "../store.ts";

export const PREFERENCE_KEY_RE = /^[a-z][a-z0-9._-]{0,63}$/;
export const MAX_PREFERENCE_VALUE_BYTES = 64 * 1024;

export interface UserPreferenceEntry {
	key: string;
	value: unknown;
	updatedAt: number;
}

export class UserPreferences {
	private readonly store: Store;
	private readonly now: () => number;

	constructor(store: Store, opts?: { now?: () => number }) {
		this.store = store;
		this.now = opts?.now ?? (() => Date.now());
	}

	private checkPrincipal(principal: string): string {
		const clean = principal.trim();
		if (!clean) fail("bad_request", "principal is required");
		return clean;
	}

	private checkKey(key: string): string {
		if (!PREFERENCE_KEY_RE.test(key)) {
			fail("bad_request", "preference key must match ^[a-z][a-z0-9._-]{0,63}$");
		}
		return key;
	}

	private encodeValue(value: unknown): { json: string; parsed: unknown } {
		if (value === undefined) {
			fail("bad_request", "preference value must be valid JSON");
		}
		let json: string;
		try {
			const encoded = JSON.stringify(value);
			if (encoded === undefined) {
				fail("bad_request", "preference value must be valid JSON");
			}
			json = encoded;
		} catch (e) {
			if (e instanceof Error && e.name === "RpcError") throw e;
			fail("bad_request", "preference value must be JSON-serializable");
		}
		if (Buffer.byteLength(json, "utf8") > MAX_PREFERENCE_VALUE_BYTES) {
			fail(
				"too_large",
				`preference value exceeds ${MAX_PREFERENCE_VALUE_BYTES} bytes`,
			);
		}
		return { json, parsed: JSON.parse(json) };
	}

	get(principal: string, key: string): UserPreferenceEntry | null {
		const p = this.checkPrincipal(principal);
		const k = this.checkKey(key);
		const row = this.store.one(
			"SELECT key, value_json, updated_at FROM user_preferences WHERE principal=? AND key=?",
			p,
			k,
		);
		if (!row) return null;
		return {
			key: String(row.key),
			value: JSON.parse(String(row.value_json)),
			updatedAt: Number(row.updated_at),
		};
	}

	getAll(principal: string): Record<string, unknown> {
		const p = this.checkPrincipal(principal);
		const out: Record<string, unknown> = {};
		for (const row of this.store.all(
			"SELECT key, value_json FROM user_preferences WHERE principal=? ORDER BY key ASC",
			p,
		)) {
			out[String(row.key)] = JSON.parse(String(row.value_json));
		}
		return out;
	}

	set(principal: string, key: string, value: unknown): UserPreferenceEntry {
		const p = this.checkPrincipal(principal);
		const k = this.checkKey(key);
		const { json, parsed } = this.encodeValue(value);
		const updatedAt = this.now();
		this.store.run(
			`INSERT INTO user_preferences(principal, key, value_json, updated_at)
			 VALUES(?,?,?,?)
			 ON CONFLICT(principal, key) DO UPDATE SET
			   value_json=excluded.value_json,
			   updated_at=excluded.updated_at`,
			p,
			k,
			json,
			updatedAt,
		);
		return { key: k, value: parsed, updatedAt };
	}

	remove(principal: string, key: string): boolean {
		const p = this.checkPrincipal(principal);
		const k = this.checkKey(key);
		const result = this.store.run(
			"DELETE FROM user_preferences WHERE principal=? AND key=?",
			p,
			k,
		);
		return result.changes > 0;
	}
}
