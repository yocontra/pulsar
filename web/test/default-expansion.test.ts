import "./window-shim.ts";
import { expect, test } from "bun:test";
import type { Hello, TreeNode } from "../src/api/types.ts";

const g = globalThis as Record<string, unknown>;
const items = new Map<string, string>();
g.localStorage = {
	getItem: (k: string) => items.get(k) ?? null,
	setItem: (k: string, v: string) => void items.set(k, v),
	removeItem: (k: string) => void items.delete(k),
};
// Effects run in a microtask.
const saved = () => new Promise((ok) => setTimeout(ok));
const KEY = "pulsar.expanded.machines";

test("a first visit that ends before the tree loads keeps the default expansion", async () => {
	const s = await import("../src/lib/store.ts");
	await saved();
	expect(items.has(KEY)).toBe(false);
	// The same read as a new page load.
	s.resetTree();
	await saved();
	expect(items.has(KEY)).toBe(false);
	expect(s.expansionPending()).toBe(true);

	s.hello.value = { machines: 1, agents: 1 } as Hello;
	s.treeLoaded([{ id: "m:studio", link: "local" } as TreeNode]);
	await saved();
	expect(items.get(KEY)).toBe('["m:studio"]');
	// A choice to close everything is kept.
	s.setExpanded("m:studio", false);
	await saved();
	expect(items.get(KEY)).toBe("[]");
	s.resetTree();
	expect(s.expansionPending()).toBe(false);
});
