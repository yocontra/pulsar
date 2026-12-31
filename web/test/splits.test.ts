import { afterAll, expect, test } from "bun:test";

const g = globalThis as Record<string, unknown>;
const names = ["localStorage", "location", "history"];
const before = names.map(
	(name) => [name, Object.getOwnPropertyDescriptor(g, name)] as const,
);
const items = new Map<string, string>();
const pane = (id: string, agent: string) => ({
	id,
	route: { view: "agent", id: agent },
});
items.set(
	"pulsar.splits.v1",
	JSON.stringify({
		panes: [pane("p1", "a"), pane("p2", "b")],
		activeId: "p1",
		layout: "horizontal",
		sizes: [50, 50],
		maximizedId: null,
	}),
);
const page = { hash: "#/a/c", href: "http://x/#/a/c" };
const go = (_state: unknown, _title: string, url: string) => {
	page.hash = url.slice(url.indexOf("#"));
};
for (const [name, value] of Object.entries({
	localStorage: {
		getItem: (k: string) => items.get(k) ?? null,
		setItem: (k: string, v: string) => void items.set(k, v),
		removeItem: (k: string) => void items.delete(k),
	},
	location: page,
	history: { state: null, pushState: go, replaceState: go },
}))
	Object.defineProperty(g, name, { value, configurable: true, writable: true });
afterAll(() => {
	for (const [name, old] of before)
		if (old) Object.defineProperty(g, name, old);
		else delete g[name];
});

const { hrefFor, route } = await import("../src/lib/router.ts");
const s = await import("../src/lib/splits.ts");
const hrefs = () => s.splitPanes.value.map((p) => hrefFor(p.route));

test("a link opened with a saved split shows in the active pane", () => {
	expect(hrefs()).toEqual(["#/a/c", "#/a/b"]);
	expect(s.activePaneId.value).toBe("p1");
	s.setActivePane("p1");
	expect(hrefFor(route.value)).toBe("#/a/c");
});

test("a saved split keeps its panes when the link is already in one, or is Home", () => {
	const saved = {
		panes: [pane("p1", "a"), pane("p2", "b")] as never,
		activeId: "p1",
		layout: "horizontal" as const,
		sizes: [50, 50],
		maximizedId: "p1",
	};
	expect(s.showRoute(saved, { view: "agent", id: "b" } as never)).toEqual({
		...saved,
		activeId: "p2",
		maximizedId: "p2",
	});
	expect(s.showRoute(saved, { view: "home" })).toEqual(saved);
	expect(s.showRoute(saved, { view: "agent", id: "a" } as never)).toEqual(
		saved,
	);
});

test("moving to another pane while one is maximized shows that pane", () => {
	s.setActivePane("p1");
	s.toggleMaximizePane("p1");
	s.setActivePane("p2");
	expect(hrefFor(route.value)).toBe("#/a/b");
	expect(s.maximizedPaneId.value).toBe("p2");
	expect(JSON.parse(items.get("pulsar.splits.v1")!)).toMatchObject({
		activeId: "p2",
		maximizedId: "p2",
	});
	s.toggleMaximizePane("p2");
	s.setActivePane("p1");
	expect(s.maximizedPaneId.value).toBeNull();
});

test("opening in a split from one pane shows both pages", () => {
	s.exitSplit();
	expect(hrefs()).toEqual(["#/a/c"]);
	s.openInSplit({ view: "agent", id: "d" } as never, "Agent d");
	expect(hrefs()).toEqual(["#/a/c", "#/a/d"]);
	expect(s.splitSizes.value).toEqual([50, 50]);
	expect(s.activePaneId.value).toBe(s.splitPanes.value[1]!.id);
	expect(hrefFor(route.value)).toBe("#/a/d");
});
