import { afterEach, expect, test } from "bun:test";
import type { ReceiptsPage } from "../src/api/types.ts";
import { allReceipts } from "../src/lib/receipt-pages.ts";

const g = globalThis as { fetch: unknown };
const realFetch = g.fetch;
afterEach(() => {
	g.fetch = realFetch;
});

test("a large broadcast gives every recipient, not only the first page", async () => {
	const ids = Array.from({ length: 250 }, (_, i) => `a${i}`);
	const page = (from: number) =>
		({
			items: ids.slice(from, from + 100).map((agentId) => ({ agentId })),
			total: 250,
			nextCursor: from + 100 < 250 ? String(from + 100) : null,
		}) as unknown as ReceiptsPage;
	g.fetch = async (url: string) =>
		Response.json(
			page(Number(new URL(url, "http://x").searchParams.get("cursor"))),
		);
	const rows = await allReceipts("m1", page(0));
	expect(rows.map((r) => r.agentId)).toEqual(ids);
});
