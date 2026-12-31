import "./window-shim.ts";
import { expect, test } from "bun:test";
import { html, makeAgentRow, text } from "./helpers.tsx";

const g = globalThis as Record<string, unknown>;
g.localStorage = {
	getItem: (k: string) => (k === "pulsar.wallView" ? "projects" : null),
	setItem: () => {},
	removeItem: () => {},
};
g.location ??= { search: "", hash: "", href: "http://x/" };
g.matchMedia ??= () => ({ matches: false, addEventListener: () => {} });
g.document ??= { documentElement: { dataset: {} }, addEventListener: () => {} };

test("the Projects view can load the rest of the agents", async () => {
	const { keys } = await import("../src/data/keys.ts");
	const { queryClient } = await import("../src/data/runtime.ts");
	const { AgentWall } = await import("../src/mobile/AgentWall.tsx");
	const { recent } = await import("../src/lib/store.ts");
	recent.value = [];
	const shown = (nextCursor: string | null) => {
		queryClient.setQueryData(keys.agents("*", "attention", 100), {
			pages: [
				{
					items: [makeAgentRow("a", { project: "api", lastSeen: 1 })],
					total: 120,
					machines: 1,
					nextCursor,
				},
			],
			pageParams: [null],
		});
		return text(html(<AgentWall />));
	};
	expect(shown("c1")).toContain("0 open, 1 loaded");
	expect(shown("c1")).toContain("Show more (119)");
	expect(shown(null)).toContain("0 open, 1 in all");
	expect(shown(null)).not.toContain("Show more");
});
