import { expect, test } from "bun:test";
import { encodeCursor, stablePage } from "../src/service/paging.ts";
import { createServiceRig } from "./http-harness.ts";

// Home sorts by recent activity, which changes while agents work. Paging
// through the tree while that order moves must return every node once.
test("tree pages stay complete while activity reorders nodes", () => {
	const rig = createServiceRig();
	try {
		const { registry, app } = rig.service;
		const base = Date.now() - 600_000;
		const ids: string[] = [];
		for (let i = 0; i < 12; i++) {
			const a = rig.seedAgent({ project: `p${i}`, cwd: `/work/p${i}` });
			registry.recordActivity(a.id, base + i * 1000);
			ids.push(a.id);
		}
		let clock = base + 100_000;
		const walk = (
			read: (cursor?: string) => {
				items: { id: string }[];
				nextCursor: string | null;
			},
			bump: (seen: Set<string>) => void,
		) => {
			const got: string[] = [];
			let cursor: string | undefined;
			for (let n = 0; n < 50; n++) {
				const p = read(cursor);
				got.push(...p.items.map((i) => i.id));
				if (!p.nextCursor) return got;
				bump(new Set(got));
				cursor = p.nextCursor;
			}
			throw new Error("pagination did not end");
		};
		// Wake the oldest node not yet served, so it jumps to the front.
		const wakeUnseen =
			(nodes: () => { id: string; agent: string }[]) => (seen: Set<string>) => {
				const last = nodes()
					.filter((n) => !seen.has(n.id))
					.at(-1);
				clock += 1000;
				if (last) registry.recordActivity(last.agent, clock);
			};

		const projects = () =>
			app.views
				.treeNodes("projects", undefined, "recent")
				.map((n) => ({ id: n.id, agent: ids[Number(n.project?.slice(1))]! }));
		const top = walk(
			(cursor) =>
				app.views.tree({ group: "projects", sort: "recent", limit: 3, cursor }),
			wakeUnseen(projects),
		);
		expect(top.length).toBe(12);
		expect(new Set(top)).toEqual(new Set(projects().map((n) => n.id)));

		const machine = app.views.treeNodes("machines")[0]!.id;
		for (let i = 0; i < 10; i++) {
			const a = rig.seedAgent({ project: "demo" });
			registry.recordActivity(a.id, base + i * 1000);
		}
		const leaf = `${machine}/p:demo`;
		const agents = () =>
			app.views
				.childNodes(leaf, undefined, "recent")
				.map((n) => ({ id: n.id, agent: n.agent!.id }));
		const children = walk(
			(cursor) =>
				app.views.children(leaf, { sort: "recent", limit: 3, cursor }),
			wakeUnseen(agents),
		);
		expect(children.length).toBe(10);
		expect(new Set(children)).toEqual(new Set(agents().map((n) => n.id)));
	} finally {
		rig.close();
	}
});

test("stable pages survive any reorder, removal and addition", () => {
	const item = (id: string) => ({ id });
	const key = (i: { id: string }) => i.id;
	let live = "abcdefghij".split("").map(item);
	const first = stablePage(live, key, "s", undefined, 4);
	expect(first.items.map(key)).toEqual(["a", "b", "c", "d"]);
	// Reverse the order, drop a served and an unserved node, add a new one.
	live = [item("k"), ...live.reverse()].filter(
		(i) => i.id !== "b" && i.id !== "f",
	);
	const second = stablePage(live, key, "s", first.nextCursor, 4);
	expect(second.items.map(key)).toEqual(["e", "g", "h"]);
	const third = stablePage(live, key, "s", second.nextCursor, 4);
	expect(third.items.map(key)).toEqual(["i", "j", "k"]);
	expect(third.nextCursor).toBeNull();
	expect(third.total).toBe(live.length);
	// Old offset cursors, and cursors for another list, use the live order.
	const legacy = stablePage(live, key, "s", encodeCursor(7), 4);
	expect(legacy.items.map(key)).toEqual(["c", "a"]);
	const other = stablePage(live, key, "t", first.nextCursor, 2);
	expect(other.items.map(key)).toEqual(["g", "e"]);
	expect(() => stablePage(live, key, "s", "bad!", 4)).toThrow("bad cursor");
});
