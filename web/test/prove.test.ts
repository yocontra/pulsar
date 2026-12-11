import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { hasPasskey, rememberPasskey } from "../src/approval/passkey.ts";
import { prove } from "../src/prove/flow.ts";

const store = new Map<string, string>();
const g = globalThis as { localStorage?: unknown };
const before = g.localStorage;
g.localStorage = {
	getItem: (k: string) => store.get(k) ?? null,
	setItem: (k: string, v: string) => store.set(k, v),
	removeItem: (k: string) => store.delete(k),
};
afterAll(() => {
	if (before === undefined) delete g.localStorage;
	else g.localStorage = before;
});

function steps(signInError?: Error) {
	const calls: string[] = [];
	return {
		calls,
		signIn: async () => {
			calls.push("signIn");
			if (signInError) throw signInError;
		},
		register: async () => {
			calls.push("register");
		},
	};
}

describe("prove", () => {
	beforeEach(() => store.clear());

	test("uses signIn with hint, clears removed passkey on NotAllowedError, keeps hint on network error", async () => {
		rememberPasskey();
		const s = steps();
		await prove(true, s);
		expect(s.calls).toEqual(["signIn"]);

		const na = Object.assign(new Error("not allowed"), {
			name: "NotAllowedError",
		});
		await expect(prove(true, steps(na))).rejects.toThrow("not allowed");
		expect(hasPasskey()).toBe(false);
		const next = steps();
		await prove(true, next);
		expect(next.calls).toEqual(["register"]);

		rememberPasskey();
		await expect(prove(true, steps(new Error("offline")))).rejects.toThrow();
		expect(hasPasskey()).toBe(true);
	});
});
