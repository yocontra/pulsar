import { expect, ready, test } from "./fixtures.ts";

type TreePage = {
	cursor: string | null;
	ids: string[];
	total: number;
	nextCursor: string | null;
};

// Home sorts machines by recent activity, which the live mock changes every
// 700 ms. Each walk through the pages (first page, then its cursors) must
// return every machine once, even when machines move between requests.
test("mobile home pages every machine once while activity reorders them", async ({
	page,
}) => {
	const pages: TreePage[] = [];
	await page.route(/\/api\/v1\/(?:tree|bootstrap)\?/, async (r) => {
		const u = new URL(r.request().url());
		if (!u.searchParams.get("group") || u.searchParams.get("parent"))
			return r.continue();
		u.searchParams.set("limit", "40");
		const res = await r.fetch({ url: u.toString() });
		const body = await res.json();
		const tree = u.pathname.endsWith("/bootstrap") ? body.tree : body;
		if (u.searchParams.get("sort") === "recent")
			pages.push({
				cursor: u.searchParams.get("cursor"),
				ids: tree.items.map((n: { id: string }) => n.id),
				total: tree.total,
				nextCursor: tree.nextCursor,
			});
		return r.fulfill({ response: res, json: body });
	});
	const walks = () => {
		const done: TreePage[][] = [];
		const open: TreePage[][] = [];
		for (const p of pages) {
			if (!p.cursor) open.push([p]);
			else {
				const i = open.findIndex((w) => w.at(-1)!.nextCursor === p.cursor);
				if (i < 0) continue;
				open[i]!.push(p);
			}
			const w = open.find((w) => w.at(-1) === p);
			if (w && !p.nextCursor) {
				done.push(w);
				open.splice(open.indexOf(w), 1);
			}
		}
		return done.filter((w) => w.length > 1);
	};

	await ready(page);
	const content = page.locator("ion-content").first();
	await expect
		.poll(async () => {
			await content.evaluate((el) =>
				(
					el as HTMLElement & { scrollToBottom(ms: number): Promise<void> }
				).scrollToBottom(0),
			);
			return page.getByTestId("pool-footer").textContent();
		})
		.toMatch(/^\S+ agents on 200 machines$/);
	await expect.poll(() => walks().length).toBeGreaterThan(0);
	for (const w of walks()) {
		const ids = w.flatMap((p) => p.ids);
		expect(ids.length - new Set(ids).size, "repeated machines").toBe(0);
		expect(new Set(ids).size, "machines in walk").toBe(w.at(-1)!.total);
	}
});
