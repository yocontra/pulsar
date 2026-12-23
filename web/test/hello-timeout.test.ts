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
