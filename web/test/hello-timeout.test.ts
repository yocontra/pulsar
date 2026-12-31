import "./window-shim.ts";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";

const g = globalThis as Record<string, unknown>;
const saved = { fetch: g.fetch, localStorage: g.localStorage };
let answer: "never" | "ok" = "never";

beforeAll(() => {
	g.localStorage ??= {
		getItem: () => null,
		setItem: () => {},
		removeItem: () => {},
	};
	g.fetch = () =>
		answer === "never"
			? new Promise(() => {})
			: Promise.resolve(Response.json({ machine: "studio", features: [] }));
});
afterAll(() => {
	g.fetch = saved.fetch;
	g.localStorage = saved.localStorage;
});

describe("a reply that stops in the middle", () => {
	const cut = (err: Error) => {
		const res = new Response("{}");
		res.json = () => Promise.reject(err);
		return res;
	};
	const get = async (err: Error, signal?: AbortSignal) => {
		const { request } = await import("../src/api/client.ts");
		const real = g.fetch;
		g.fetch = async () => cut(err);
		return request("/usage", { signal })
			.catch((e: unknown) => e)
			.finally(() => {
				g.fetch = real;
			});
	};

	test("is an offline error, as when the request itself fails", async () => {
		for (const err of [
			new TypeError("network error"),
			new DOMException("timed out", "TimeoutError"),
		])
			expect(await get(err)).toMatchObject({ kind: "offline" });
	});

	test("keeps the caller's own abort and a bad body", async () => {
		const abort = new DOMException("aborted", "AbortError");
		expect(await get(abort, new AbortController().signal)).toBe(abort);
		const bad = new SyntaxError("Unexpected token");
		expect(await get(bad)).toBe(bad);
	});
});

describe("the first hello", () => {
	test("fails as 'cannot reach Pulsar' when the daemon does not answer in time", async () => {
		const { api, ApiError } = await import("../src/api/client.ts");
		answer = "never";
		const err = await api.hello(undefined, 20).catch((e: unknown) => e);
		expect(err).toBeInstanceOf(ApiError);
		// "daemon-down" opens the connection failure screen with "Try again";
		// the store ignores kind "http".
		expect((err as InstanceType<typeof ApiError>).kind).toBe("daemon-down");
	});

	test("answers as before when the daemon is in time", async () => {
		const { api } = await import("../src/api/client.ts");
		answer = "ok";
		expect((await api.hello(undefined, 1000)).machine).toBe("studio");
	});

	test("a caller's own signal keeps its own timeout", async () => {
		const { api } = await import("../src/api/client.ts");
		answer = "never";
		const quick = Promise.race([
			api.hello(new AbortController().signal, 10).catch((e: unknown) => e),
			new Promise((r) => setTimeout(() => r("still waiting"), 60)),
		]);
		expect(await quick).toBe("still waiting");
	});
});
