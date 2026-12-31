import { afterEach, beforeEach, expect, test } from "bun:test";
import { setSessionToken } from "../src/api/client.ts";
import type { CommandRule } from "../src/api/types.ts";
import {
	guardrails,
	integrations,
	loadGuardrails,
	loadIntegrations,
	saveGuardrails,
	saveIntegrations,
} from "../src/settings/data.ts";

const g = globalThis as { fetch: unknown };
const realFetch = g.fetch;
beforeEach(() => setSessionToken("t"));
afterEach(() => {
	setSessionToken(null);
	g.fetch = realFetch;
	guardrails.value = null;
	integrations.value = null;
});

/** Holds each GET until `release`; a save answers at once. */
function server(old: unknown, saved: unknown) {
	const held: Array<() => void> = [];
	g.fetch = async (_: string, init?: { method?: string }) => {
		if ((init?.method ?? "GET") !== "GET") return Response.json(saved);
		await new Promise<void>((r) => held.push(r));
		return Response.json(old);
	};
	return { release: () => held.shift()!() };
}
const rule = (id: string) => ({ id, pattern: id }) as CommandRule;

test("a slow load does not put back guardrails that a save removed", async () => {
	guardrails.value = [rule("old")];
	const s = server({ rules: [rule("old")] }, { rules: [] });
	const load = loadGuardrails();
	expect(await saveGuardrails([], "Deleted")).toBe(true);
	s.release();
	await load;
	expect(guardrails.value).toEqual([]);
});

test("a slow load does not put back an old integration status", async () => {
	const s = server({ llm: "old" }, { llm: "new" });
	const load = loadIntegrations();
	expect(await saveIntegrations({ llm: {} }, "Saved")).toBe(true);
	s.release();
	await load;
	expect(integrations.value).toEqual({ llm: "new" } as never);
});
